/**
 * Logical replication of the wire server (https://www.postgresql.org/docs/18/logical-replication.html):
 * replication slots, the per-database log of committed changes they retain, change capture from
 * the engine, and the walsender that streams `pgoutput` over CopyBoth.
 *
 * - **Capture** runs only while a database has a logical slot: each statement's changes to
 *   published tables are diffed from the tuples the statement replaced (tuples are identity
 *   stable), paired into UPDATEs by replica identity key, then by position, and buffered in the
 *   session with the transactional logical messages it emitted. A commit appends the buffer to
 *   the database's log as one transaction; a rollback, failed statement or ROLLBACK TO SAVEPOINT
 *   drops what it buffered. Nothing is captured, and nothing costs anything, without a slot.
 * - **Slots** keep the log from their consistent point and stream from their confirmed flush LSN
 *   after a reconnect. Each slot may retain at most `maxRetainedBytes` of changes; a slot that
 *   falls further behind is invalidated (`wal_status = 'lost'`), the way `max_slot_wal_keep_size`
 *   invalidates one, and START_REPLICATION on it fails with 55000.
 * - Slots and the log live in memory: they do not survive a restart of the server, and the
 *   durable mode does not persist them.
 */
import type { Database } from "../api/database.ts";
import { PostgresError } from "../errors/error.ts";
import {
  isPartitioned,
  publications,
  publishedAs,
  publishedColumns,
  replicaIdentity,
  replicaIdentityColumns,
  takeTruncate,
} from "../executor/publication.ts";
import type { ReplicationHooks, ReplicationSlotInfo } from "../runtime/database-context.ts";
import { typeIdOid } from "../schema/reg-types.ts";
import type { PublicationData } from "../storage/catalog-ext.ts";
import type { DatabaseState, TableData } from "../storage/database-state.ts";
import { datumText, type Datum, UTC_OUTPUT } from "../types/value.ts";
import {
  formatLsn,
  pgNowMicros,
  pgoutput,
  type RelationColumn,
  type RelationInfo,
  readI64,
  type TupleValues,
  walsender,
} from "./pgoutput.ts";
import { backend, type ByteReader, type FieldDescription, utf8 } from "./protocol.ts";
import { wireTypeModifier } from "./type-modifier.ts";

export interface ReplicationOptions {
  /** max_replication_slots: how many slots the server keeps (53400 past it). Default 10. */
  maxSlots?: number;
  /** The most bytes of changes one slot may retain before it is invalidated. Default 64 MiB. */
  maxRetainedBytes?: number;
  /** How often an idle walsender sends a keepalive. Default 10 s. */
  keepaliveMs?: number;
  /** wal_sender_timeout: a walsender whose client stays silent this long is ended. Default 60 s. */
  walSenderTimeoutMs?: number;
}

const DEFAULT_MAX_RETAINED_BYTES = 64 * 1024 * 1024;

const error = (message: string, code: string, extra: { detail?: string; hint?: string } = {}) =>
  Object.assign(new PostgresError("internal", message, code), extra);

// --- captured changes -----------------------------------------------------------------------------

/** How one publication publishes a captured table. */
interface PublishedRelation {
  readonly rel: RelationInfo;
  /** for each column of `rel`, the index of the captured table's column */
  readonly columns: readonly number[];
  readonly insert: boolean;
  readonly update: boolean;
  readonly delete: boolean;
  readonly truncate: boolean;
}

/** A table a change was captured from, and the publications that publish it at that moment. */
interface CapturedTable {
  readonly oid: number;
  /** column count of the captured tuples */
  readonly width: number;
  /** replica identity: key column indexes; FULL sends whole old rows */
  readonly keys: readonly number[];
  readonly full: boolean;
  readonly pubs: ReadonlyMap<string, PublishedRelation>;
  /** user-defined column types (enums, composites, domains): pgoutput sends a Type message first */
  readonly types: ReadonlyArray<{ oid: number; schema: string; name: string }>;
}

type Tuple = ReadonlyArray<string | null>;

export type CapturedChange =
  | { readonly kind: "insert"; readonly lsn: bigint; readonly table: CapturedTable; readonly row: Tuple }
  | {
      readonly kind: "update";
      readonly lsn: bigint;
      readonly table: CapturedTable;
      readonly old: Tuple;
      readonly row: Tuple;
    }
  | { readonly kind: "delete"; readonly lsn: bigint; readonly table: CapturedTable; readonly old: Tuple }
  | {
      readonly kind: "truncate";
      readonly lsn: bigint;
      readonly tables: readonly CapturedTable[];
      readonly cascade: boolean;
      readonly restartIdentity: boolean;
    }
  | { readonly kind: "message"; readonly lsn: bigint; readonly prefix: string; readonly content: Uint8Array };

/** What a session has captured in its open transaction (or autocommit statement). */
export class ReplicationBuffer {
  changes: CapturedChange[] = [];
  bytes = 0;

  mark(): { changes: number; bytes: number } {
    return { changes: this.changes.length, bytes: this.bytes };
  }

  restore(mark: { changes: number; bytes: number }): void {
    this.changes.length = Math.min(this.changes.length, mark.changes);
    this.bytes = Math.min(this.bytes, mark.bytes);
  }

  clear(): void {
    this.changes = [];
    this.bytes = 0;
  }

  push(change: CapturedChange): void {
    this.changes.push(change);
    this.bytes += changeBytes(change);
  }
}

function tupleBytes(tuple: Tuple | undefined): number {
  let n = 0;
  for (const v of tuple ?? []) n += v === null ? 1 : v.length + 5;
  return n;
}

function changeBytes(change: CapturedChange): number {
  switch (change.kind) {
    case "insert":
      return 48 + tupleBytes(change.row);
    case "update":
      return 48 + tupleBytes(change.row) + tupleBytes(change.old);
    case "delete":
      return 48 + tupleBytes(change.old);
    case "truncate":
      return 48 + change.tables.length * 4;
    case "message":
      return 48 + change.prefix.length + change.content.byteLength;
  }
}

// --- capture --------------------------------------------------------------------------------------

/** Statement-level information capture needs beyond the tuples: which tables a TRUNCATE emptied. */
export interface StatementTruncate {
  readonly tables: ReadonlySet<number>;
  readonly cascade: boolean;
  readonly restartIdentity: boolean;
}

/**
 * Capture one statement (or a commit's deferred work) of `session` into its buffer, when the
 * database has a slot. `before` is the state the statement started from.
 */
export function captureInto(
  manager: ReplicationManager,
  database: string,
  buffer: ReplicationBuffer,
  before: DatabaseState,
  after: DatabaseState,
): void {
  const truncate = takeTruncate(after);
  if (!manager.capturing(database)) return;
  for (const change of captureStatement(before, after, () => manager.allocate(database), truncate)) buffer.push(change);
}

function capturedTable(state: DatabaseState, table: TableData, pubs: readonly PublicationData[]): CapturedTable | null {
  const all = new Map<number, TableData>();
  for (const schema of state.schemas.values()) for (const t of schema.tables.values()) all.set(t.oid, t);
  const lookup = (oid: number) => all.get(oid) ?? null;
  const ident = replicaIdentity(state, table);
  const keyNames = replicaIdentityColumns(state, table);
  const keys = keyNames.map((name) => table.columnIndex(name)).filter((i) => i >= 0);
  const types: Array<{ oid: number; schema: string; name: string }> = [];
  const relationOf = (as: TableData, names: readonly string[]): RelationInfo => {
    const asKeys = new Set(replicaIdentityColumns(state, as));
    const columns: RelationColumn[] = names.map((name) => {
      const meta = as.columns.find((c) => c.name === name)!;
      const typeOid = typeIdOid(state, meta.type.id);
      if (typeOid >= 16384 && !types.some((t) => t.oid === typeOid)) {
        const [schema, typeName] = userTypeName(state, meta.type.id, meta.domain);
        types.push({ oid: typeOid, schema, name: typeName });
      }
      return {
        name,
        typeOid,
        typmod: wireTypeModifier(meta.type.id, meta.type.mod ?? null),
        // FULL identifies a row by every column
        key: asKeys.has(name),
      };
    });
    return { oid: as.oid, schema: as.schema, name: as.name, replicaIdentity: replicaIdentity(state, as), columns };
  };
  const out = new Map<string, PublishedRelation>();
  for (const pub of pubs) {
    const as = publishedAs(state, pub, table, lookup);
    if (!as) continue;
    const names = publishedColumns(pub, as);
    const columns = names.map((name) => table.columnIndex(name));
    if (columns.some((i) => i < 0)) continue;
    out.set(pub.name, {
      rel: relationOf(as.table, names),
      columns,
      insert: pub.insert,
      update: pub.update,
      delete: pub.delete,
      truncate: pub.truncate,
    });
  }
  if (out.size === 0) return null;
  return { oid: table.oid, width: table.columns.length, keys, full: ident === "f", pubs: out, types };
}

function userTypeName(state: DatabaseState, id: string, domain: string | null): [string, string] {
  const key = domain ?? (id.startsWith("enum:") ? id.slice(5) : id);
  const dot = key.indexOf(".");
  if (dot > 0) return [key.slice(0, dot), key.slice(dot + 1)];
  return [state.currentSchema(), key];
}

function textRow(table: TableData, row: Datum[]): Tuple {
  return table.columns.map((column, i) => {
    const value = row[i];
    if (value === null || value === undefined) return null;
    try {
      return datumText(column.type.id, value, UTC_OUTPUT);
    } catch {
      return String(value);
    }
  });
}

function sameOnCommonColumns(before: TableData, after: TableData, a: Datum[], b: Datum[]): boolean {
  for (let i = 0; i < after.columns.length; i++) {
    const j = before.columns === after.columns ? i : before.columnIndex(after.columns[i]!.name);
    if (j < 0) continue;
    const x = a[j],
      y = b[i];
    if (x === y) continue;
    if (x === null || y === null || x === undefined || y === undefined) return false;
    const tx = datumText(before.columns[j]!.type.id, x, UTC_OUTPUT);
    const ty = datumText(after.columns[i]!.type.id, y, UTC_OUTPUT);
    if (tx !== ty) return false;
  }
  return true;
}

/**
 * The changes one statement made to published tables, from the state before it to the state
 * after it. Tables whose tuples were only copied (DDL rewrites, trigger bookkeeping) produce nothing.
 */
export function captureStatement(
  before: DatabaseState,
  after: DatabaseState,
  allocate: () => bigint,
  truncate: StatementTruncate | null,
): CapturedChange[] {
  const pubs = [...publications(after).values()];
  if (pubs.length === 0) return [];
  const out: CapturedChange[] = [];
  const truncated: CapturedTable[] = [];
  const rowChanges: Array<() => void> = [];
  for (const [schemaName, schema] of after.schemas) {
    const previous = before.schemas.get(schemaName);
    for (const [name, table] of schema.tables) {
      const old = previous?.tables.get(name);
      if (old === table) continue;
      if (table.temp || table.unlogged) continue;
      if (isPartitioned(after, table)) continue;
      if (old && old.oid !== table.oid) continue;
      const captured = capturedTable(after, table, pubs);
      if (!captured) continue;
      if (truncate?.tables.has(table.oid)) {
        truncated.push(captured);
        const rows = table.serializationRows();
        rowChanges.push(() => {
          for (const row of rows)
            out.push({ kind: "insert", lsn: allocate(), table: captured, row: textRow(table, row) });
        });
        continue;
      }
      rowChanges.push(() => diffTable(old, table, captured, allocate, out));
    }
  }
  if (truncated.length > 0) {
    out.push({
      kind: "truncate",
      lsn: allocate(),
      tables: truncated,
      cascade: truncate!.cascade,
      restartIdentity: truncate!.restartIdentity,
    });
  }
  for (const run of rowChanges) run();
  return out;
}

function diffTable(
  old: TableData | undefined,
  table: TableData,
  captured: CapturedTable,
  allocate: () => bigint,
  out: CapturedChange[],
): void {
  const oldRows = old?.serializationRows() ?? [];
  const newRows = table.serializationRows();
  const olds = new Set(oldRows);
  const news = new Set(newRows);
  const removed: Array<{ row: Datum[]; at: number }> = [];
  oldRows.forEach((row, at) => {
    if (!news.has(row)) removed.push({ row, at });
  });
  const added: Array<{ row: Datum[]; at: number }> = [];
  newRows.forEach((row, at) => {
    if (!olds.has(row)) added.push({ row, at });
  });
  if (removed.length === 0 && added.length === 0) return;
  const source = old ?? table;
  // pair removed and added tuples into updates: by replica identity key, then by position
  const pairs: Array<[Datum[], Datum[]]> = [];
  const pairedOld = new Set<Datum[]>();
  const pairedNew = new Set<Datum[]>();
  const keyNames = captured.full ? [] : captured.keys.map((i) => table.columns[i]!.name);
  if (keyNames.length > 0 && removed.length > 0 && added.length > 0) {
    const oldKey = keyNames.map((n) => source.columnIndex(n));
    const newKey = keyNames.map((n) => table.columnIndex(n));
    if (oldKey.every((i) => i >= 0) && newKey.every((i) => i >= 0)) {
      const byKey = new Map<string, Datum[]>();
      for (const { row } of removed) {
        byKey.set(
          JSON.stringify(oldKey.map((i, k) => keyText(source, i, row[i]!, table.columns[newKey[k]!]!.type.id))),
          row,
        );
      }
      for (const { row } of added) {
        const key = JSON.stringify(newKey.map((i) => keyText(table, i, row[i]!, table.columns[i]!.type.id)));
        const match = byKey.get(key);
        if (match && !pairedOld.has(match)) {
          pairs.push([match, row]);
          pairedOld.add(match);
          pairedNew.add(row);
        }
      }
    }
  }
  if (oldRows.length === newRows.length) {
    for (const { row, at } of removed) {
      if (pairedOld.has(row)) continue;
      const candidate = newRows[at];
      if (candidate && !olds.has(candidate) && !pairedNew.has(candidate)) {
        pairs.push([row, candidate]);
        pairedOld.add(row);
        pairedNew.add(candidate);
      }
    }
  }
  for (const { row } of removed) {
    if (pairedOld.has(row)) continue;
    out.push({ kind: "delete", lsn: allocate(), table: captured, old: textRow(source, row) });
  }
  for (const [before, after] of pairs) {
    // a tuple copied by a rewrite (ALTER TABLE, a trigger's bookkeeping) is not a change
    if (sameOnCommonColumns(source, table, before, after)) continue;
    out.push({
      kind: "update",
      lsn: allocate(),
      table: captured,
      old: alignOld(source, table, before),
      row: textRow(table, after),
    });
  }
  for (const { row } of added) {
    if (pairedNew.has(row)) continue;
    out.push({ kind: "insert", lsn: allocate(), table: captured, row: textRow(table, row) });
  }
}

function keyText(table: TableData, index: number, value: Datum, asType: string): string | null {
  if (value === null || value === undefined) return null;
  try {
    return datumText(table.columns[index]!.type.id, value, UTC_OUTPUT);
  } catch {
    return `${asType}:${String(value)}`;
  }
}

/** The old tuple laid out in the new table's columns (a column added since is null). */
function alignOld(source: TableData, table: TableData, row: Datum[]): Tuple {
  const text = textRow(source, row);
  if (source.columns === table.columns) return text;
  return table.columns.map((column) => {
    const i = source.columnIndex(column.name);
    return i >= 0 ? (text[i] ?? null) : null;
  });
}

// --- the log ---------------------------------------------------------------------------------

interface LoggedTransaction {
  readonly kind: "transaction";
  readonly xid: number;
  readonly commitLsn: bigint;
  readonly endLsn: bigint;
  readonly commitTime: bigint;
  readonly changes: readonly CapturedChange[];
  readonly bytes: number;
  /** bytes logged up to and including this entry */
  readonly total: number;
}

interface LoggedMessage {
  readonly kind: "message";
  readonly commitLsn: bigint;
  readonly endLsn: bigint;
  readonly change: Extract<CapturedChange, { kind: "message" }>;
  readonly bytes: number;
  readonly total: number;
}

type LogEntry = LoggedTransaction | LoggedMessage;

class DatabaseLog {
  entries: LogEntry[] = [];
  total = 0;

  /** Bytes logged after `lsn` (what a slot confirmed up to `lsn` still retains). */
  retainedAfter(lsn: bigint): number {
    let lo = 0,
      hi = this.entries.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.entries[mid]!.commitLsn < lsn) lo = mid + 1;
      else hi = mid;
    }
    if (lo >= this.entries.length) return 0;
    const first = this.entries[lo]!;
    return this.total - (first.total - first.bytes);
  }

  /** Forget every entry before `lsn`. */
  trim(lsn: bigint): void {
    let i = 0;
    while (i < this.entries.length && this.entries[i]!.endLsn <= lsn) i++;
    if (i > 0) this.entries.splice(0, i);
  }
}

interface Slot {
  readonly name: string;
  readonly database: string;
  readonly plugin: string;
  /** the session whose disconnect drops a temporary slot */
  readonly temporaryOwner: number | null;
  activePid: number | null;
  stream: WalSender | null;
  readonly consistentLsn: bigint;
  confirmedFlush: bigint;
  /** set once the slot retained more than the cap */
  invalidated: boolean;
  inactiveSince: bigint | null;
}

/** A snapshot exported by CREATE_REPLICATION_SLOT: the database as of the slot's consistent point. */
interface ExportedSnapshot {
  readonly database: string;
  readonly state: DatabaseState;
  readonly owner: number;
}

/** What the replication manager needs of the server around it. */
export interface ReplicationHost {
  database(name: string): Database | undefined;
  /** the session running the current statement */
  currentSession(): ReplicationSession | null;
  now(): number;
}

/** What replication needs of a connection. */
export interface ReplicationSession {
  readonly pid: number;
  readonly databaseName: string;
  replicationBuffer?: ReplicationBuffer;
}

export class ReplicationManager {
  readonly slots = new Map<string, Slot>();
  private readonly logs = new Map<string, DatabaseLog>();
  private readonly snapshots = new Map<string, ExportedSnapshot>();
  private position = 0x1000000n;
  private snapshotCounter = 0;
  private xidCounter = 1000;
  readonly maxSlots: number;
  readonly maxRetainedBytes: number;
  readonly keepaliveMs: number;
  readonly walSenderTimeoutMs: number;

  constructor(
    private readonly host: ReplicationHost,
    options: ReplicationOptions = {},
  ) {
    this.maxSlots = options.maxSlots ?? 10;
    this.maxRetainedBytes = options.maxRetainedBytes ?? DEFAULT_MAX_RETAINED_BYTES;
    this.keepaliveMs = options.keepaliveMs ?? 10_000;
    this.walSenderTimeoutMs = options.walSenderTimeoutMs ?? 60_000;
  }

  // --- WAL position -------------------------------------------------------------------------

  /** The current WAL position: it moves on with every transaction (as the engine's own formula does) and every logged change. */
  currentLsn(database?: string): bigint {
    const db = database ? this.host.database(database) : undefined;
    if (db) {
      const formula = BigInt(0x1000000 + db.state.xidCounter * 0x100);
      if (formula > this.position) this.position = formula;
    }
    return this.position;
  }

  /** A new WAL position for a record of `size` bytes. */
  allocate(database: string, size = 0x28): bigint {
    const at = this.currentLsn(database) + 0x10n;
    this.position = at + BigInt(size);
    return at;
  }

  /** Whether `database` has a usable logical slot, so its statements' changes are captured. */
  capturing(database: string): boolean {
    for (const slot of this.slots.values()) if (slot.database === database && !slot.invalidated) return true;
    return false;
  }

  // --- the engine's hooks -------------------------------------------------------------------

  hooks(database: string): ReplicationHooks {
    return {
      slots: () => this.slotInfo(),
      currentLsn: () => formatLsn(this.currentLsn(database)),
      emitMessage: (transactional, prefix, content) => this.emitMessage(database, transactional, prefix, content),
      createSlot: (name, plugin, temporary) => {
        const session = this.host.currentSession();
        const slot = this.createSlot(database, name, plugin, temporary ? (session?.pid ?? null) : null);
        return { slotName: slot.name, lsn: formatLsn(slot.consistentLsn) };
      },
      dropSlot: (name) => this.dropSlot(name, this.host.currentSession()?.pid ?? null, false),
    };
  }

  private emitMessage(database: string, transactional: boolean, prefix: string, content: Uint8Array): string {
    const lsn = this.allocate(database, 0x30 + content.byteLength);
    if (!this.capturing(database)) return formatLsn(lsn);
    const change = { kind: "message" as const, lsn, prefix, content: content.slice() };
    const session = this.host.currentSession();
    if (transactional && session?.replicationBuffer) session.replicationBuffer.push(change);
    else
      this.append(database, {
        kind: "message",
        commitLsn: lsn,
        endLsn: lsn + 0x30n,
        change,
        bytes: changeBytes(change),
        total: 0,
      });
    return formatLsn(lsn);
  }

  slotInfo(): ReplicationSlotInfo[] {
    return [...this.slots.values()].map((slot) => ({
      slotName: slot.name,
      plugin: slot.plugin,
      databaseOid: 0,
      database: slot.database,
      temporary: slot.temporaryOwner !== null,
      activePid: slot.activePid,
      catalogXmin: slot.invalidated ? null : 1,
      restartLsn: slot.invalidated ? null : formatLsn(slot.confirmedFlush),
      confirmedFlushLsn: formatLsn(slot.confirmedFlush),
      walStatus: slot.invalidated ? "lost" : "reserved",
      safeWalSize: slot.invalidated ? null : BigInt(Math.max(0, this.maxRetainedBytes - this.retained(slot))),
      inactiveSince: slot.activePid === null ? slot.inactiveSince : null,
      invalidationReason: slot.invalidated ? "wal_removed" : null,
    }));
  }

  private retained(slot: Slot): number {
    return this.logs.get(slot.database)?.retainedAfter(slot.confirmedFlush) ?? 0;
  }

  // --- slots ---------------------------------------------------------------------------------

  createSlot(database: string, name: string, plugin: string, temporaryOwner: number | null): Slot {
    if (!/^[a-z0-9_]+$/.test(name)) {
      throw error(`replication slot name "${name}" contains invalid character`, "42602", {
        hint: "Replication slot names may only contain lower case letters, numbers, and the underscore character.",
      });
    }
    if (name.length > 63) throw error(`replication slot name "${name}" is too long`, "42622");
    if (this.slots.has(name)) throw error(`replication slot "${name}" already exists`, "42710");
    if (this.slots.size >= this.maxSlots) {
      throw error("all replication slots are in use", "53400", {
        hint: 'Free one or increase "max_replication_slots".',
      });
    }
    if (plugin !== "pgoutput") {
      throw error(`could not access file "${plugin}": No such file or directory`, "58P01", {
        detail: "This server's logical decoding has the pgoutput plugin only.",
      });
    }
    const lsn = this.allocate(database);
    const slot: Slot = {
      name,
      database,
      plugin,
      temporaryOwner,
      activePid: null,
      stream: null,
      consistentLsn: lsn,
      confirmedFlush: lsn,
      invalidated: false,
      inactiveSince: this.nowMicros(),
    };
    this.slots.set(name, slot);
    if (!this.logs.has(database)) this.logs.set(database, new DatabaseLog());
    return slot;
  }

  /** Export the database as of now under a new snapshot name (valid until `release`). */
  exportSnapshot(database: string, state: DatabaseState, owner: number): string {
    this.snapshotCounter++;
    const name = `00000003-${this.snapshotCounter.toString(16).toUpperCase().padStart(8, "0")}-1`;
    this.snapshots.set(name, { database, state, owner });
    return name;
  }

  /** The exported snapshot `name`, for SET TRANSACTION SNAPSHOT. */
  importSnapshot(name: string, database: string): DatabaseState {
    const snapshot = this.snapshots.get(name);
    if (!snapshot) throw error(`invalid snapshot identifier: "${name}"`, "22023");
    if (snapshot.database !== database) {
      throw error("cannot import a snapshot from a different database", "0A000");
    }
    return snapshot.state;
  }

  /** Forget the snapshots `owner` exported (its next command, or its disconnect). */
  releaseSnapshots(owner: number): void {
    for (const [name, snapshot] of this.snapshots) if (snapshot.owner === owner) this.snapshots.delete(name);
  }

  dropSlot(name: string, requester: number | null, _wait: boolean): void {
    const slot = this.slots.get(name);
    if (!slot) throw error(`replication slot "${name}" does not exist`, "42704");
    if (slot.activePid !== null && slot.activePid !== requester) {
      throw error(`replication slot "${name}" is active for PID ${slot.activePid}`, "55006");
    }
    slot.stream?.stop();
    this.slots.delete(name);
    this.trimLog(slot.database);
  }

  /** A session ended: its temporary slots go, its exported snapshots and active slot are released. */
  sessionEnded(pid: number): void {
    this.releaseSnapshots(pid);
    for (const slot of [...this.slots.values()]) {
      if (slot.activePid === pid) {
        slot.stream?.stop();
        slot.activePid = null;
        slot.stream = null;
        slot.inactiveSince = this.nowMicros();
      }
      if (slot.temporaryOwner === pid) {
        this.slots.delete(slot.name);
        this.trimLog(slot.database);
      }
    }
  }

  /** Every slot of `database` (DROP DATABASE refuses while there are any). */
  slotsOf(database: string): Slot[] {
    return [...this.slots.values()].filter((slot) => slot.database === database);
  }

  /** Forget every slot and change (the cluster's databases were replaced). */
  reset(): void {
    for (const slot of this.slots.values()) slot.stream?.stop();
    this.slots.clear();
    this.logs.clear();
    this.snapshots.clear();
  }

  private nowMicros(): bigint {
    return pgNowMicros(this.host.now());
  }

  // --- committing -----------------------------------------------------------------------------

  /** Append the session's buffered changes as one committed transaction (nothing when it is empty). */
  commit(database: string, buffer: ReplicationBuffer, xid: number | null): void {
    if (buffer.changes.length === 0) return;
    const changes = buffer.changes;
    const bytes = buffer.bytes;
    buffer.clear();
    if (!this.capturing(database)) return;
    const commitLsn = this.allocate(database);
    const entry: LoggedTransaction = {
      kind: "transaction",
      xid: xid ?? this.xidCounter++,
      commitLsn,
      endLsn: commitLsn + 0x30n,
      commitTime: this.nowMicros(),
      changes,
      bytes,
      total: 0,
    };
    this.position = entry.endLsn > this.position ? entry.endLsn : this.position;
    this.append(database, entry);
  }

  private append(database: string, entry: LogEntry): void {
    const log = this.logs.get(database);
    if (!log) return;
    log.total += entry.bytes;
    const stored = { ...entry, total: log.total } as LogEntry;
    log.entries.push(stored);
    for (const slot of this.slots.values()) {
      if (slot.database !== database || slot.invalidated) continue;
      if (this.retained(slot) > this.maxRetainedBytes) this.invalidate(slot);
    }
    for (const slot of this.slots.values()) {
      if (slot.database === database && !slot.invalidated) slot.stream?.deliver(stored);
    }
    this.trimLog(database);
  }

  private invalidate(slot: Slot): void {
    slot.invalidated = true;
    slot.stream?.fail(invalidatedError(slot.name));
  }

  /** Drop the log entries every valid slot of `database` has confirmed. */
  private trimLog(database: string): void {
    const log = this.logs.get(database);
    if (!log) return;
    const valid = [...this.slots.values()].filter((s) => s.database === database && !s.invalidated);
    if (valid.length === 0) {
      log.entries = [];
      return;
    }
    let min = valid[0]!.confirmedFlush;
    for (const s of valid) if (s.confirmedFlush < min) min = s.confirmedFlush;
    log.trim(min);
  }

  // --- streaming --------------------------------------------------------------------------------

  /** START_REPLICATION SLOT name LOGICAL lsn (options): stream the slot to `out`. */
  startStream(database: string, pid: number, command: StartReplicationCommand, out: StreamOutput): WalSender {
    const slot = this.slots.get(command.slot);
    if (!slot) throw error(`replication slot "${command.slot}" does not exist`, "42704");
    if (slot.database !== database) {
      throw error(`replication slot "${slot.name}" was not created in this database`, "55000");
    }
    if (slot.activePid !== null && slot.activePid !== pid) {
      throw error(`replication slot "${slot.name}" is active for PID ${slot.activePid}`, "55006");
    }
    if (slot.invalidated) throw invalidatedError(slot.name);
    const options = pgoutputOptions(command.options);
    const sender = new WalSender(this, slot, command.lsn, options, out);
    slot.activePid = pid;
    slot.stream = sender;
    slot.inactiveSince = null;
    sender.start(this.logs.get(database)?.entries ?? []);
    return sender;
  }

  /** The client confirmed it flushed up to `lsn`. */
  confirm(slot: Slot, lsn: bigint): void {
    if (lsn > slot.confirmedFlush) {
      slot.confirmedFlush = lsn;
      this.trimLog(slot.database);
    }
  }

  released(slot: Slot, sender: WalSender): void {
    if (slot.stream !== sender) return;
    slot.stream = null;
    slot.activePid = null;
    slot.inactiveSince = this.nowMicros();
  }

  now(): number {
    return this.host.now();
  }
}

const invalidatedError = (name: string) =>
  error(`can no longer get changes from replication slot "${name}"`, "55000", {
    detail: "This slot has been invalidated because it exceeded the maximum reserved size.",
  });

// --- pgoutput options -----------------------------------------------------------------------

interface PgoutputOptions {
  readonly protoVersion: number;
  readonly publications: readonly string[];
  readonly messages: boolean;
}

function boolOption(name: string, value: string | null): boolean {
  const v = (value ?? "true").toLowerCase();
  if (["true", "on", "yes", "1", "t"].includes(v)) return true;
  if (["false", "off", "no", "0", "f"].includes(v)) return false;
  throw error(`${name} requires a Boolean value`, "22023");
}

/** pgoutput's START_REPLICATION options, checked the way the plugin checks them. */
function pgoutputOptions(options: ReadonlyArray<{ name: string; value: string | null }>): PgoutputOptions {
  let protoVersion: number | null = null;
  let publicationNames: string[] | null = null;
  let messages = false;
  const seen = new Set<string>();
  for (const { name, value } of options) {
    if (seen.has(name)) throw error("conflicting or redundant options", "42601");
    seen.add(name);
    switch (name) {
      case "proto_version": {
        const n = Number(value);
        if (!Number.isInteger(n)) throw error(`invalid proto_version`, "22023");
        protoVersion = n;
        break;
      }
      case "publication_names":
        publicationNames = splitIdentifiers(value ?? "");
        break;
      case "messages":
        messages = boolOption(name, value);
        break;
      case "binary":
        if (boolOption(name, value)) {
          throw error("binary mode of pgoutput is not supported by this server", "0A000");
        }
        break;
      case "streaming":
        // in-progress transactions are never streamed: each is sent once it commits
        if (!["on", "off", "true", "false", "parallel", "1", "0"].includes((value ?? "on").toLowerCase())) {
          throw error(`invalid value for parameter "streaming": "${value}"`, "22023");
        }
        break;
      case "two_phase":
        boolOption(name, value);
        break;
      case "origin":
        if (!["any", "none"].includes((value ?? "").toLowerCase())) {
          throw error(`unrecognized origin value: "${value}"`, "22023");
        }
        break;
      default:
        throw error(`unrecognized pgoutput option: ${name}`, "22023");
    }
  }
  if (protoVersion === null) throw error('option "proto_version" missing', "22023");
  if (protoVersion > 4) {
    throw error(`client sent proto_version=${protoVersion} but server only supports protocol 4 or lower`, "0A000");
  }
  if (protoVersion < 1) {
    throw error(`client sent proto_version=${protoVersion} but server only supports protocol 1 or higher`, "0A000");
  }
  if (publicationNames === null) throw error('option "publication_names" missing', "22023");
  return { protoVersion, publications: publicationNames, messages };
}

/** A comma-separated list of (possibly quoted) identifiers, as `publication_names` holds. */
function splitIdentifiers(text: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    while (i < text.length && /[\s,]/.test(text[i]!)) i++;
    if (i >= text.length) break;
    if (text[i] === '"') {
      let name = "";
      i++;
      while (i < text.length) {
        if (text[i] === '"' && text[i + 1] === '"') {
          name += '"';
          i += 2;
        } else if (text[i] === '"') {
          i++;
          break;
        } else name += text[i++];
      }
      out.push(name);
    } else {
      let name = "";
      while (i < text.length && text[i] !== ",") name += text[i++];
      out.push(name.trim().toLowerCase());
    }
  }
  return out;
}

// --- the walsender ----------------------------------------------------------------------------

/** Where a walsender writes, and how it ends its connection. */
export interface StreamOutput {
  write(bytes: Uint8Array): void;
  /** the stream failed: send the error and end the connection */
  fail(error: PostgresError): void;
}

export class WalSender {
  private readonly startAt: bigint;
  private readonly relations = new Map<number, string>();
  private readonly typesSent = new Set<number>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastReply: number;
  private stopped = false;
  /** the end of the last transaction sent (or skipped) */
  private sent: bigint;

  constructor(
    private readonly manager: ReplicationManager,
    private readonly slot: Slot,
    requested: bigint,
    private readonly options: PgoutputOptions,
    private readonly out: StreamOutput,
  ) {
    this.startAt = requested > slot.confirmedFlush ? requested : slot.confirmedFlush;
    this.sent = this.startAt;
    this.lastReply = manager.now();
  }

  start(entries: readonly LogEntry[]): void {
    this.out.write(walsender.copyBothResponse());
    for (const entry of entries) this.deliver(entry);
    const interval = this.manager.keepaliveMs;
    this.timer = setInterval(() => this.tick(), interval);
    (this.timer as { unref?: () => void }).unref?.();
  }

  private tick(): void {
    if (this.stopped) return;
    const silent = this.manager.now() - this.lastReply;
    const timeout = this.manager.walSenderTimeoutMs;
    if (timeout > 0 && silent > timeout) {
      this.fail(error("terminating walsender process due to replication timeout", "08006"));
      return;
    }
    this.keepalive(timeout > 0 && silent >= timeout / 2);
  }

  keepalive(replyRequested: boolean): void {
    if (this.stopped) return;
    const end = this.manager.currentLsn(this.slot.database);
    this.out.write(
      walsender.keepalive(end > this.sent ? end : this.sent, pgNowMicros(this.manager.now()), replyRequested),
    );
  }

  /** Stream one log entry, unless it is before where this stream starts or no publication has it. */
  deliver(entry: LogEntry): void {
    if (this.stopped) return;
    if (entry.commitLsn < this.startAt) return;
    if (entry.kind === "message") {
      if (this.options.messages) {
        const c = entry.change;
        this.xlog(c.lsn, pgoutput.message(false, c.lsn, c.prefix, c.content));
      }
      this.sent = entry.endLsn;
      return;
    }
    const messages = this.encode(entry);
    if (messages.length > 0) {
      const first = entry.changes[0]?.lsn ?? entry.commitLsn;
      this.xlog(first, pgoutput.begin(entry.commitLsn, entry.commitTime, entry.xid));
      for (const [lsn, data] of messages) this.xlog(lsn, data);
      this.xlog(entry.commitLsn, pgoutput.commit(entry.commitLsn, entry.endLsn, entry.commitTime));
    }
    this.sent = entry.endLsn;
  }

  private xlog(lsn: bigint, data: Uint8Array): void {
    const end = this.manager.currentLsn(this.slot.database);
    this.out.write(walsender.xlogData(lsn, end, pgNowMicros(this.manager.now()), data));
  }

  /** This stream's messages for one transaction: Relation / Type before first use, then the changes. */
  private encode(entry: LoggedTransaction): Array<[bigint, Uint8Array]> {
    const out: Array<[bigint, Uint8Array]> = [];
    const pick = (table: CapturedTable): PublishedRelation | null => {
      for (const name of this.options.publications) {
        const found = table.pubs.get(name);
        if (found) return found;
      }
      return null;
    };
    const describe = (lsn: bigint, table: CapturedTable, published: PublishedRelation) => {
      for (const type of table.types) {
        if (this.typesSent.has(type.oid)) continue;
        if (!published.rel.columns.some((c) => c.typeOid === type.oid)) continue;
        this.typesSent.add(type.oid);
        out.push([lsn, pgoutput.type(type.oid, type.schema, type.name)]);
      }
      const signature = JSON.stringify(published.rel);
      if (this.relations.get(published.rel.oid) !== signature) {
        this.relations.set(published.rel.oid, signature);
        out.push([lsn, pgoutput.relation(published.rel)]);
      }
    };
    const project = (published: PublishedRelation, row: Tuple): TupleValues =>
      published.columns.map((i) => row[i] ?? null);
    const keyTuple = (table: CapturedTable, published: PublishedRelation, row: Tuple): TupleValues =>
      published.columns.map((i, k) =>
        published.rel.columns[k]!.key || table.keys.includes(i) ? (row[i] ?? null) : null,
      );
    for (const change of entry.changes) {
      switch (change.kind) {
        case "message":
          if (this.options.messages)
            out.push([change.lsn, pgoutput.message(true, change.lsn, change.prefix, change.content)]);
          break;
        case "insert": {
          const published = pick(change.table);
          if (!published?.insert) break;
          describe(change.lsn, change.table, published);
          out.push([change.lsn, pgoutput.insert(published.rel.oid, project(published, change.row))]);
          break;
        }
        case "update": {
          const published = pick(change.table);
          if (!published?.update) break;
          describe(change.lsn, change.table, published);
          let old: { kind: "K" | "O"; values: TupleValues } | null = null;
          if (change.table.full) old = { kind: "O", values: project(published, change.old) };
          else if (change.table.keys.some((i) => change.old[i] !== change.row[i])) {
            old = { kind: "K", values: keyTuple(change.table, published, change.old) };
          }
          out.push([change.lsn, pgoutput.update(published.rel.oid, old, project(published, change.row))]);
          break;
        }
        case "delete": {
          const published = pick(change.table);
          if (!published?.delete) break;
          if (!change.table.full && change.table.keys.length === 0) break;
          describe(change.lsn, change.table, published);
          const old = change.table.full
            ? { kind: "O" as const, values: project(published, change.old) }
            : { kind: "K" as const, values: keyTuple(change.table, published, change.old) };
          out.push([change.lsn, pgoutput.delete(published.rel.oid, old)]);
          break;
        }
        case "truncate": {
          const relids: number[] = [];
          for (const table of change.tables) {
            const published = pick(table);
            if (!published?.truncate || relids.includes(published.rel.oid)) continue;
            describe(change.lsn, table, published);
            relids.push(published.rel.oid);
          }
          if (relids.length > 0) {
            const options = (change.cascade ? 1 : 0) | (change.restartIdentity ? 2 : 0);
            out.push([change.lsn, pgoutput.truncate(relids, options)]);
          }
          break;
        }
      }
    }
    // a transaction that published nothing but its messages still needs them; one with nothing is skipped
    return out;
  }

  /** A CopyData from the client: a Standby status update ('r') or hot standby feedback ('h'). */
  receive(data: Uint8Array): void {
    this.lastReply = this.manager.now();
    const kind = data[0];
    if (kind === 0x72 && data.byteLength >= 34) {
      const flush = readI64(data, 9);
      const write = readI64(data, 1);
      const confirmed = flush > 0n ? flush : write;
      if (confirmed > 0n) this.manager.confirm(this.slot, confirmed);
      if (data[33] === 1) this.keepalive(false);
    }
  }

  /** The client ended the stream (CopyDone). */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.timer !== null) clearInterval(this.timer);
    this.timer = null;
    this.manager.released(this.slot, this);
  }

  fail(failure: PostgresError): void {
    if (this.stopped) return;
    this.stop();
    this.out.fail(failure);
  }

  get active(): boolean {
    return !this.stopped;
  }
}

// --- replication commands -------------------------------------------------------------------

export interface StartReplicationCommand {
  readonly kind: "start_replication";
  readonly slot: string;
  readonly lsn: bigint;
  readonly options: ReadonlyArray<{ name: string; value: string | null }>;
}

export type ReplicationCommand =
  | { readonly kind: "identify_system" }
  | {
      readonly kind: "create_replication_slot";
      readonly slot: string;
      readonly temporary: boolean;
      readonly physical: boolean;
      readonly plugin: string;
      readonly snapshot: "export" | "use" | "nothing";
    }
  | { readonly kind: "drop_replication_slot"; readonly slot: string; readonly wait: boolean }
  | StartReplicationCommand
  | { readonly kind: "unsupported"; readonly command: string };

/** A replication command's words: identifiers (lower-cased unless quoted), 'strings', punctuation. */
function words(text: string): Array<{ value: string; quoted: boolean; string: boolean }> {
  const out: Array<{ value: string; quoted: boolean; string: boolean }> = [];
  let i = 0;
  while (i < text.length) {
    const c = text[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "(" || c === ")" || c === ",") {
      out.push({ value: c, quoted: false, string: false });
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      let value = "";
      i++;
      while (i < text.length) {
        if (text[i] === c && text[i + 1] === c) {
          value += c;
          i += 2;
        } else if (text[i] === c) {
          i++;
          break;
        } else value += text[i++];
      }
      out.push({ value, quoted: c === '"', string: c === "'" });
      continue;
    }
    let value = "";
    while (i < text.length && !/[\s(),]/.test(text[i]!)) value += text[i++];
    out.push({ value: value.toLowerCase(), quoted: false, string: false });
  }
  return out;
}

const syntaxError = (text: string) => error(`syntax error in replication command: ${text}`, "42601");

/** The replication command `text` is, or null when it is ordinary SQL. */
export function parseReplicationCommand(text: string): ReplicationCommand | null {
  const sql = text.trim().replace(/;\s*$/, "");
  const head = /^([a-z_]+)/i.exec(sql)?.[1]?.toUpperCase();
  if (!head) return null;
  if (
    ![
      "IDENTIFY_SYSTEM",
      "CREATE_REPLICATION_SLOT",
      "DROP_REPLICATION_SLOT",
      "START_REPLICATION",
      "READ_REPLICATION_SLOT",
      "TIMELINE_HISTORY",
      "BASE_BACKUP",
      "ALTER_REPLICATION_SLOT",
      "UPLOAD_MANIFEST",
    ].includes(head)
  ) {
    return null;
  }
  const w = words(sql);
  let at = 1;
  const next = () => w[at++];
  const ident = () => {
    const t = next();
    if (!t || t.string || ["(", ")", ","].includes(t.value)) throw syntaxError(sql);
    return t.value;
  };
  const kw = (word: string) => {
    const t = w[at];
    if (t && !t.quoted && !t.string && t.value === word) {
      at++;
      return true;
    }
    return false;
  };
  switch (head) {
    case "IDENTIFY_SYSTEM":
      return { kind: "identify_system" };
    case "CREATE_REPLICATION_SLOT": {
      const slot = ident();
      const temporary = kw("temporary");
      if (kw("physical")) {
        return { kind: "create_replication_slot", slot, temporary, physical: true, plugin: "", snapshot: "nothing" };
      }
      if (!kw("logical")) throw syntaxError(sql);
      const plugin = ident();
      let snapshot: "export" | "use" | "nothing" = "export";
      if (kw("(")) {
        while (at < w.length && w[at]!.value !== ")") {
          const name = ident();
          const value = w[at] && w[at]!.value !== "," && w[at]!.value !== ")" ? w[at++]!.value.toLowerCase() : null;
          if (name === "snapshot") {
            if (value !== "export" && value !== "use" && value !== "nothing") {
              throw error(`unrecognized value for CREATE_REPLICATION_SLOT option "snapshot": "${value}"`, "42601");
            }
            snapshot = value;
          } else if (!["two_phase", "reserve_wal", "failover"].includes(name)) {
            throw error(`unrecognized option: ${name}`, "42601");
          }
          kw(",");
        }
        if (!kw(")")) throw syntaxError(sql);
      } else {
        while (at < w.length) {
          const option = ident();
          if (option === "export_snapshot") snapshot = "export";
          else if (option === "noexport_snapshot") snapshot = "nothing";
          else if (option === "use_snapshot") snapshot = "use";
          else if (option !== "two_phase" && option !== "reserve_wal") throw syntaxError(sql);
        }
      }
      return { kind: "create_replication_slot", slot, temporary, physical: false, plugin, snapshot };
    }
    case "DROP_REPLICATION_SLOT": {
      const slot = ident();
      const wait = kw("wait");
      if (at < w.length) throw syntaxError(sql);
      return { kind: "drop_replication_slot", slot, wait };
    }
    case "START_REPLICATION": {
      if (!kw("slot")) return { kind: "unsupported", command: "START_REPLICATION PHYSICAL" };
      const slot = ident();
      if (kw("physical")) return { kind: "unsupported", command: "START_REPLICATION PHYSICAL" };
      if (!kw("logical")) throw syntaxError(sql);
      const lsnText = next()?.value ?? "";
      const match = /^([0-9a-f]{1,8})\/([0-9a-f]{1,8})$/i.exec(lsnText);
      if (!match) throw syntaxError(sql);
      const lsn = (BigInt(`0x${match[1]}`) << 32n) | BigInt(`0x${match[2]}`);
      const options: Array<{ name: string; value: string | null }> = [];
      if (kw("(")) {
        while (at < w.length && w[at]!.value !== ")") {
          const name = ident();
          const t = w[at];
          let value: string | null = null;
          if (t && t.value !== "," && t.value !== ")") {
            value = t.value;
            at++;
          }
          options.push({ name, value });
          kw(",");
        }
        if (!kw(")")) throw syntaxError(sql);
      }
      return { kind: "start_replication", slot, lsn, options };
    }
    default:
      return { kind: "unsupported", command: head };
  }
}

// --- command results ------------------------------------------------------------------------

const TEXT_OID = 25;
const INT4_OID = 23;

function field(name: string, typeOid = TEXT_OID): FieldDescription {
  return { name, typeOid, typeLen: typeOid === INT4_OID ? 4 : -1, format: 0 };
}

/** A replication command's one-row result: RowDescription, DataRow, CommandComplete. */
export function commandRows(
  tag: string,
  columns: ReadonlyArray<[name: string, typeOid?: number]>,
  row: ReadonlyArray<string | null>,
): Uint8Array[] {
  return [
    backend.rowDescription(columns.map(([name, oid]) => field(name, oid))),
    backend.dataRow(row.map((v) => (v === null ? null : utf8.encode(v)))),
    backend.commandComplete(tag),
  ];
}

/** Read the body of a client CopyData during streaming. */
export function copyDataBody(body: ByteReader): Uint8Array {
  return body.rest();
}
