import { connect, type Socket } from "node:net";

/**
 * A protocol-3.0 client for logical replication tests: a `replication=database` startup, the
 * walsender commands over simple Query, the CopyBoth stream, and a decoder of the `pgoutput`
 * messages it carries (https://www.postgresql.org/docs/18/protocol-logicalrep-message-formats.html).
 */

export type BackendMessage = { type: string; body: Uint8Array };

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const frame = (type: string | null, body: Uint8Array): Buffer => {
  const length = Buffer.alloc(4);
  length.writeInt32BE(body.length + 4);
  return Buffer.concat([type === null ? Buffer.alloc(0) : Buffer.from(type), length, Buffer.from(body)]);
};
const cstring = (s: string): number[] => [...encoder.encode(s), 0];

export const lsnText = (lsn: bigint): string =>
  `${(lsn >> 32n).toString(16).toUpperCase()}/${(lsn & 0xffffffffn).toString(16).toUpperCase()}`;
export const parseLsnText = (text: string): bigint => {
  const [hi, lo] = text.split("/");
  return (BigInt(`0x${hi}`) << 32n) | BigInt(`0x${lo}`);
};

/** The ErrorResponse fields as `{ C: code, M: message, ... }`. */
export const errorFields = (message: BackendMessage): Record<string, string> => {
  const fields: Record<string, string> = {};
  let i = 0;
  while (i < message.body.length && message.body[i] !== 0) {
    const key = String.fromCharCode(message.body[i] as number);
    let end = i + 1;
    while (message.body[end] !== 0) end++;
    fields[key] = decoder.decode(message.body.subarray(i + 1, end));
    i = end + 1;
  }
  return fields;
};

/** DataRow cells of every row in `messages`, as text. */
export const rows = (messages: BackendMessage[]): Array<Array<string | null>> =>
  messages
    .filter((m) => m.type === "D")
    .map((m) => {
      const view = new DataView(m.body.buffer, m.body.byteOffset, m.body.byteLength);
      const count = view.getInt16(0);
      const cells: Array<string | null> = [];
      let at = 2;
      for (let i = 0; i < count; i++) {
        const length = view.getInt32(at);
        at += 4;
        if (length === -1) cells.push(null);
        else {
          cells.push(decoder.decode(m.body.subarray(at, at + length)));
          at += length;
        }
      }
      return cells;
    });

/** RowDescription column names. */
export const columnNames = (messages: BackendMessage[]): string[] => {
  const message = messages.find((m) => m.type === "T");
  if (!message) return [];
  const view = new DataView(message.body.buffer, message.body.byteOffset, message.body.byteLength);
  const names: string[] = [];
  let at = 2;
  for (let i = 0; i < view.getInt16(0); i++) {
    let end = at;
    while (message.body[end] !== 0) end++;
    names.push(decoder.decode(message.body.subarray(at, end)));
    at = end + 1 + 18;
  }
  return names;
};

export const failure = (messages: BackendMessage[]): Record<string, string> | null => {
  const message = messages.find((m) => m.type === "E");
  return message ? errorFields(message) : null;
};

// --- the CopyBoth stream ---------------------------------------------------------------------

export type Tuple = Array<string | null | "unchanged">;

export type Decoded =
  | { tag: "B"; finalLsn: bigint; commitTime: bigint; xid: number }
  | { tag: "C"; flags: number; commitLsn: bigint; endLsn: bigint; commitTime: bigint }
  | {
      tag: "R";
      relid: number;
      schema: string;
      name: string;
      replicaIdentity: string;
      columns: Array<{ key: boolean; name: string; typeOid: number; typmod: number }>;
    }
  | { tag: "Y"; oid: number; schema: string; name: string }
  | { tag: "I"; relid: number; row: Tuple }
  | { tag: "U"; relid: number; key: Tuple | null; old: Tuple | null; row: Tuple }
  | { tag: "D"; relid: number; key: Tuple | null; old: Tuple | null }
  | { tag: "T"; relids: number[]; options: number }
  | { tag: "M"; transactional: boolean; lsn: bigint; prefix: string; content: string }
  | { tag: "O"; lsn: bigint; name: string };

export type StreamMessage =
  | { kind: "xlog"; start: bigint; end: bigint; message: Decoded }
  | { kind: "keepalive"; end: bigint; replyRequested: boolean };

class Reader {
  at = 0;
  readonly view: DataView;
  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  u8(): number {
    return this.view.getUint8(this.at++);
  }
  i16(): number {
    const v = this.view.getInt16(this.at);
    this.at += 2;
    return v;
  }
  i32(): number {
    const v = this.view.getInt32(this.at);
    this.at += 4;
    return v;
  }
  i64(): bigint {
    const v = this.view.getBigInt64(this.at);
    this.at += 8;
    return v;
  }
  cstring(): string {
    let end = this.at;
    while (this.bytes[end] !== 0) end++;
    const s = decoder.decode(this.bytes.subarray(this.at, end));
    this.at = end + 1;
    return s;
  }
  take(n: number): Uint8Array {
    const out = this.bytes.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }
  tuple(): Tuple {
    const n = this.i16();
    const out: Tuple = [];
    for (let i = 0; i < n; i++) {
      const kind = String.fromCharCode(this.u8());
      if (kind === "n") out.push(null);
      else if (kind === "u") out.push("unchanged");
      else out.push(decoder.decode(this.take(this.i32())));
    }
    return out;
  }
}

export function decodePgoutput(bytes: Uint8Array): Decoded {
  const r = new Reader(bytes);
  const tag = String.fromCharCode(r.u8());
  switch (tag) {
    case "B":
      return { tag, finalLsn: r.i64(), commitTime: r.i64(), xid: r.i32() };
    case "C":
      return { tag, flags: r.u8(), commitLsn: r.i64(), endLsn: r.i64(), commitTime: r.i64() };
    case "R": {
      const relid = r.i32();
      const schema = r.cstring();
      const name = r.cstring();
      const replicaIdentity = String.fromCharCode(r.u8());
      const n = r.i16();
      const columns = Array.from({ length: n }, () => ({
        key: r.u8() === 1,
        name: r.cstring(),
        typeOid: r.i32(),
        typmod: r.i32(),
      }));
      return { tag, relid, schema, name, replicaIdentity, columns };
    }
    case "Y":
      return { tag, oid: r.i32(), schema: r.cstring(), name: r.cstring() };
    case "I": {
      const relid = r.i32();
      r.u8(); // N
      return { tag, relid, row: r.tuple() };
    }
    case "U": {
      const relid = r.i32();
      let key: Tuple | null = null;
      let old: Tuple | null = null;
      let kind = String.fromCharCode(r.u8());
      if (kind === "K") key = r.tuple();
      if (kind === "O") old = r.tuple();
      if (kind !== "N") kind = String.fromCharCode(r.u8());
      return { tag, relid, key, old, row: r.tuple() };
    }
    case "D": {
      const relid = r.i32();
      const kind = String.fromCharCode(r.u8());
      const values = r.tuple();
      return { tag, relid, key: kind === "K" ? values : null, old: kind === "O" ? values : null };
    }
    case "T": {
      const n = r.i32();
      const options = r.u8();
      return { tag, options, relids: Array.from({ length: n }, () => r.i32()) };
    }
    case "M": {
      const transactional = r.u8() === 1;
      const lsn = r.i64();
      const prefix = r.cstring();
      const content = decoder.decode(r.take(r.i32()));
      return { tag, transactional, lsn, prefix, content };
    }
    case "O":
      return { tag, lsn: r.i64(), name: r.cstring() };
    default:
      throw new Error(`unknown pgoutput message ${tag}`);
  }
}

export class ReplicationClient {
  private buffer = Buffer.alloc(0);
  private waiting: (() => void) | null = null;
  closed = false;

  private constructor(private readonly socket: Socket) {
    socket.on("data", (chunk) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.waiting?.();
    });
    socket.on("close", () => {
      this.closed = true;
      this.waiting?.();
    });
  }

  /** Connect and run the startup; resolves with the startup messages (an `E` when it failed). */
  static async connect(
    port: number,
    options: { user?: string; database?: string; replication?: string | null } = {},
  ): Promise<{ client: ReplicationClient; startup: BackendMessage[] }> {
    const socket = connect({ host: "127.0.0.1", port });
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", resolve);
      socket.once("error", reject);
    });
    const client = new ReplicationClient(socket);
    const params = [...cstring("user"), ...cstring(options.user ?? "postgres")];
    params.push(...cstring("database"), ...cstring(options.database ?? "postgres"));
    if (options.replication !== null)
      params.push(...cstring("replication"), ...cstring(options.replication ?? "database"));
    params.push(0);
    const version = [0, 3, 0, 0];
    socket.write(frame(null, new Uint8Array([...version, ...params])));
    const startup = await client.untilReadyOrError();
    return { client, startup };
  }

  static async open(port: number, options: { user?: string; database?: string } = {}): Promise<ReplicationClient> {
    const { client, startup } = await ReplicationClient.connect(port, options);
    const error = failure(startup);
    if (error) throw new Error(`startup failed: ${error.C} ${error.M}`);
    return client;
  }

  async next(timeoutMs = 5000): Promise<BackendMessage> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (this.buffer.length >= 5) {
        const length = this.buffer.readInt32BE(1);
        if (this.buffer.length >= length + 1) {
          const type = String.fromCharCode(this.buffer[0] as number);
          const body = new Uint8Array(this.buffer.subarray(5, length + 1));
          this.buffer = this.buffer.subarray(length + 1);
          return { type, body };
        }
      }
      if (this.closed) throw new Error("connection closed");
      const left = deadline - Date.now();
      if (left <= 0) throw new Error("timed out waiting for a message");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiting = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.waiting = null;
    }
  }

  private async untilReadyOrError(): Promise<BackendMessage[]> {
    const messages: BackendMessage[] = [];
    for (;;) {
      let message: BackendMessage;
      try {
        message = await this.next();
      } catch (error) {
        if (this.closed) return messages;
        throw error;
      }
      messages.push(message);
      if (message.type === "Z") return messages;
    }
  }

  /** Send a simple Query and collect the response up to ReadyForQuery. */
  async simple(sql: string): Promise<BackendMessage[]> {
    this.socket.write(frame("Q", new Uint8Array(cstring(sql))));
    return this.untilReadyOrError();
  }

  /** Send START_REPLICATION; resolves with CopyBothResponse, or the error. */
  async startReplication(sql: string): Promise<BackendMessage> {
    this.socket.write(frame("Q", new Uint8Array(cstring(sql))));
    const message = await this.next();
    if (message.type === "E") await this.next(); // ReadyForQuery
    return message;
  }

  /** The next CopyData of the stream, decoded. */
  async receive(timeoutMs = 5000): Promise<StreamMessage> {
    const message = await this.next(timeoutMs);
    if (message.type !== "d") {
      const detail = message.type === "E" ? JSON.stringify(errorFields(message)) : message.type;
      throw new Error(`expected CopyData, got ${detail}`);
    }
    const r = new Reader(message.body);
    const kind = String.fromCharCode(r.u8());
    if (kind === "k") {
      const end = r.i64();
      r.i64();
      return { kind: "keepalive", end, replyRequested: r.u8() === 1 };
    }
    const start = r.i64();
    const end = r.i64();
    r.i64();
    return { kind: "xlog", start, end, message: decodePgoutput(message.body.subarray(25)) };
  }

  /** The decoded messages of the next transaction (Begin .. Commit), skipping keepalives. */
  async transaction(timeoutMs = 5000): Promise<Decoded[]> {
    const out: Decoded[] = [];
    for (;;) {
      const next = await this.receive(timeoutMs);
      if (next.kind === "keepalive") continue;
      out.push(next.message);
      if (next.message.tag === "C") return out;
    }
  }

  /** Nothing but keepalives arrives within `ms`. */
  async quiet(ms = 150): Promise<Decoded[]> {
    const got: Decoded[] = [];
    const deadline = Date.now() + ms;
    for (;;) {
      const left = deadline - Date.now();
      if (left <= 0) return got;
      try {
        const next = await this.receive(left);
        if (next.kind === "xlog") got.push(next.message);
      } catch (error) {
        if (String(error).includes("timed out")) return got;
        throw error;
      }
    }
  }

  /** Standby status update: written, flushed and applied up to `lsn`. */
  standbyStatus(lsn: bigint, replyRequested = false): void {
    const body = Buffer.alloc(34);
    body[0] = 0x72; // r
    body.writeBigInt64BE(lsn, 1);
    body.writeBigInt64BE(lsn, 9);
    body.writeBigInt64BE(lsn, 17);
    body.writeBigInt64BE(0n, 25);
    body[33] = replyRequested ? 1 : 0;
    this.socket.write(frame("d", new Uint8Array(body)));
  }

  /** COPY ... FROM STDIN with `data`; resolves with the messages up to ReadyForQuery. */
  async copyIn(sql: string, data: string): Promise<BackendMessage[]> {
    this.socket.write(frame("Q", new Uint8Array(cstring(sql))));
    const response = await this.next();
    if (response.type !== "G") return [response, ...(await this.untilReadyOrError())];
    this.socket.write(frame("d", encoder.encode(data)));
    this.socket.write(frame("c", new Uint8Array()));
    return this.untilReadyOrError();
  }

  /** End the stream (CopyDone) and collect the response up to ReadyForQuery. */
  async copyDone(): Promise<BackendMessage[]> {
    this.socket.write(frame("c", new Uint8Array()));
    const messages: BackendMessage[] = [];
    for (;;) {
      const message = await this.next();
      if (message.type === "d") continue; // in flight before the server saw CopyDone
      messages.push(message);
      if (message.type === "Z") return messages;
    }
  }

  close(): void {
    this.socket.destroy();
  }
}
