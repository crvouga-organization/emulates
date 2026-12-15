/**
 * The streaming replication protocol's CopyBoth messages and the `pgoutput` logical decoding
 * output plugin's binary format, as PostgreSQL 18 sends them:
 * https://www.postgresql.org/docs/18/protocol-replication.html and
 * https://www.postgresql.org/docs/18/protocol-logicalrep-message-formats.html
 *
 * Every LSN is an Int64, every timestamp Int64 microseconds since 2000-01-01 UTC.
 */
import { ByteWriter, message } from "./protocol.ts";

const encoder = new TextEncoder();

/** `X/Y` text of an LSN (both halves upper-case hex), as pg_lsn prints it. */
export function formatLsn(lsn: bigint): string {
  return `${(lsn >> 32n).toString(16).toUpperCase()}/${(lsn & 0xffffffffn).toString(16).toUpperCase()}`;
}

/** An LSN written `X/Y`; null when the text is not one. */
export function parseLsn(text: string): bigint | null {
  const match = /^([0-9a-fA-F]{1,8})\/([0-9a-fA-F]{1,8})$/.exec(text.trim());
  if (!match) return null;
  return (BigInt(`0x${match[1]}`) << 32n) | BigInt(`0x${match[2]}`);
}

/** Microseconds since 2000-01-01 UTC: the replication protocol's clock. */
export function pgNowMicros(nowMs: number): bigint {
  return BigInt(Math.round(nowMs * 1000)) - 946_684_800_000_000n;
}

function i64(w: ByteWriter, value: bigint): ByteWriter {
  const v = BigInt.asUintN(64, value);
  w.i32(Number(BigInt.asIntN(32, v >> 32n)));
  w.i32(Number(BigInt.asIntN(32, v & 0xffffffffn)));
  return w;
}

/** A column of a relation as a Relation message describes it. */
export interface RelationColumn {
  readonly name: string;
  readonly typeOid: number;
  readonly typmod: number;
  /** part of the replica identity */
  readonly key: boolean;
}

/** A published relation: what a Relation message carries. */
export interface RelationInfo {
  readonly oid: number;
  readonly schema: string;
  readonly name: string;
  /** relreplident: d, n, f or i */
  readonly replicaIdentity: string;
  readonly columns: readonly RelationColumn[];
}

/** Column values in text format; null is SQL NULL, undefined an unchanged column left out (`n` in a key tuple). */
export type TupleValues = ReadonlyArray<string | null | undefined>;

function tuple(w: ByteWriter, values: TupleValues): void {
  w.i16(values.length);
  for (const value of values) {
    if (value === null || value === undefined) {
      w.u8(0x6e); // n
    } else {
      const bytes = encoder.encode(value);
      w.u8(0x74).i32(bytes.byteLength).bytes(bytes); // t
    }
  }
}

/** Build one pgoutput message body. */
function body(fill: (w: ByteWriter) => void): Uint8Array {
  const w = new ByteWriter();
  fill(w);
  return w.take();
}

export const pgoutput = {
  begin: (finalLsn: bigint, commitTime: bigint, xid: number) =>
    body((w) => {
      w.u8(0x42); // B
      i64(w, finalLsn);
      i64(w, commitTime);
      w.i32(xid);
    }),
  commit: (commitLsn: bigint, endLsn: bigint, commitTime: bigint) =>
    body((w) => {
      w.u8(0x43); // C
      w.u8(0);
      i64(w, commitLsn);
      i64(w, endLsn);
      i64(w, commitTime);
    }),
  relation: (rel: RelationInfo) =>
    body((w) => {
      w.u8(0x52); // R
      w.i32(rel.oid);
      w.cstring(rel.schema === "pg_catalog" ? "" : rel.schema);
      w.cstring(rel.name);
      w.u8(rel.replicaIdentity.charCodeAt(0));
      w.i16(rel.columns.length);
      for (const c of rel.columns) {
        w.u8(c.key ? 1 : 0);
        w.cstring(c.name);
        w.i32(c.typeOid);
        w.i32(c.typmod);
      }
    }),
  type: (oid: number, schema: string, name: string) =>
    body((w) => {
      w.u8(0x59); // Y
      w.i32(oid);
      w.cstring(schema);
      w.cstring(name);
    }),
  insert: (relid: number, values: TupleValues) =>
    body((w) => {
      w.u8(0x49); // I
      w.i32(relid);
      w.u8(0x4e); // N
      tuple(w, values);
    }),
  update: (relid: number, old: { kind: "K" | "O"; values: TupleValues } | null, values: TupleValues) =>
    body((w) => {
      w.u8(0x55); // U
      w.i32(relid);
      if (old) {
        w.u8(old.kind.charCodeAt(0));
        tuple(w, old.values);
      }
      w.u8(0x4e); // N
      tuple(w, values);
    }),
  delete: (relid: number, old: { kind: "K" | "O"; values: TupleValues }) =>
    body((w) => {
      w.u8(0x44); // D
      w.i32(relid);
      w.u8(old.kind.charCodeAt(0));
      tuple(w, old.values);
    }),
  truncate: (relids: readonly number[], options: number) =>
    body((w) => {
      w.u8(0x54); // T
      w.i32(relids.length);
      w.u8(options);
      for (const relid of relids) w.i32(relid);
    }),
  message: (transactional: boolean, lsn: bigint, prefix: string, content: Uint8Array) =>
    body((w) => {
      w.u8(0x4d); // M
      w.u8(transactional ? 1 : 0);
      i64(w, lsn);
      w.cstring(prefix);
      w.i32(content.byteLength);
      w.bytes(content);
    }),
  origin: (lsn: bigint, name: string) =>
    body((w) => {
      w.u8(0x4f); // O
      i64(w, lsn);
      w.cstring(name);
    }),
};

/** The CopyBoth stream's messages (each a backend CopyData) and CopyBothResponse. */
export const walsender = {
  copyBothResponse: () => message("W", (w) => w.u8(0).i16(0)),
  /** XLogData: `w`, start of the data, current end of WAL, send time, the plugin's bytes. */
  xlogData: (dataStart: bigint, walEnd: bigint, sendTime: bigint, data: Uint8Array) =>
    message("d", (w) => {
      w.u8(0x77);
      i64(w, dataStart);
      i64(w, walEnd);
      i64(w, sendTime);
      w.bytes(data);
    }),
  /** Primary keepalive: `k`, current end of WAL, send time, whether a reply is requested. */
  keepalive: (walEnd: bigint, sendTime: bigint, replyRequested: boolean) =>
    message("d", (w) => {
      w.u8(0x6b);
      i64(w, walEnd);
      i64(w, sendTime);
      w.u8(replyRequested ? 1 : 0);
    }),
};

/** Read an Int64 from a client CopyData body (Standby status update). */
export function readI64(bytes: Uint8Array, at: number): bigint {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return (BigInt(view.getUint32(at)) << 32n) | BigInt(view.getUint32(at + 4));
}
