import { type BindValue, bindValueToTyped } from "../api/bind.ts";
import { Database } from "../api/database.ts";
import { Statement, type TextResultSet } from "../api/statement.ts";
import type { CopyStmt, Expr, RowLockClause, SelectStmt } from "../ast/nodes.ts";
import { referencedRow, uniqueKeyOf, uniqueSpecsFor } from "../constraints/enforce.ts";
import { isPostgresError, PostgresError } from "../errors/error.ts";
import { runInImplicitTransaction } from "../executor/call.ts";
import { type CursorData, copyCursors } from "../executor/cursors.ts";
import { finishCreateIndex, prepareCreateIndex } from "../executor/ddl.ts";
import { leavesInvalidIndexOnFailure, refusedInTransactionBlock } from "../executor/maintenance.ts";
import { takeTruncate } from "../executor/publication.ts";
import { type ExecEnv, inferColumnName } from "../executor/relation.ts";
import { executeCopyFromData } from "../executor/session.ts";
import { EngineCtx } from "../expressions/context.ts";
import { parse as parseSql } from "../parser/index.ts";
import { clockMicros } from "../runtime/clock.ts";
import { setDatabaseCatalogContext } from "../runtime/database-context.ts";
import { notifyStatement, type StatementObservation } from "../runtime/statement-observer.ts";
import { statementTimeoutError, timeoutSettingMs } from "../runtime/statement-timeout.ts";
import { type IndexBuildProgress, recordTransaction, withoutUsageTracking } from "../schema/statistics.ts";
import { splitStatements } from "../sql/split.ts";
import type { DatabaseState, IndexMeta, PreparedStatement, RowChange, TableData } from "../storage/database-state.ts";
import { findRole } from "../storage/roles.ts";
import { resolveCollation } from "../types/collation.ts";
import { UNIX_EPOCH_MICROS_FROM_PG } from "../types/datetime.ts";
import { type Datum, datumText, typeOid, UTC_OUTPUT } from "../types/value.ts";
import { binaryEncodable, binaryResult, decodeBinaryParam } from "./binary.ts";
import { type Cluster, LockWait, type Session, type SocketAddresses } from "./cluster.ts";
import { type DurableCommit, storageFailure } from "./durable.ts";
import type { LockMode, RelationLockMode } from "./lock-modes.ts";
import { lockedMutationQuery } from "./lock-probe.ts";
import { inferParamOids } from "./param-types.ts";
import {
  type ByteReader,
  backend,
  type ErrorFields,
  type FieldDescription,
  FrameParser,
  type FrontendMessage,
  PROTOCOL_3_0,
  ProtocolError,
  utf8,
} from "./protocol.ts";
import { formatLsn } from "./pgoutput.ts";
import {
  captureInto,
  commandRows,
  parseReplicationCommand,
  ReplicationBuffer,
  type ReplicationCommand,
  type WalSender,
} from "./replication.ts";
import { planRowLocks, type RowLockTarget } from "./row-locks.ts";
import { type ScramCredentialStore, ScramServer } from "./scram.ts";
import { applyStartupSettings, StartupError, startupSettings } from "./startup.ts";
import type { StreamSocket } from "./stream.ts";
import { wireTypeModifier } from "./type-modifier.ts";
import {
  capture,
  mergeWorkspace,
  refreshWorkspace,
  rowChanges,
  serializationFailure,
  syncSequences,
  tableChanges,
} from "./workspace.ts";

/** One statement's outcome, before it is written to the wire. */
type Outcome = { empty: true } | { empty: false; result: TextResultSet; tag: string };

type Prepared = {
  name: string;
  sql: string;
  /** The OIDs `Parse` declared; zero where the client left the type to the server. */
  paramOids: number[];
  /** `paramOids` with the zeros replaced by the types inferred from the SQL. */
  resolvedOids?: number[];
};
type TransactionWorkspace = {
  xid: number;
  start: bigint;
  db: Database;
  /** The committed state the transaction last saw. */
  base: DatabaseState;
  /** The transaction's own state when it last saw that one. */
  refreshed: DatabaseState;
  firstSnapshot: boolean;
  revision: number;
  writes: boolean;
  savepoints: Array<{
    name: string;
    base: DatabaseState;
    refreshed: DatabaseState;
    writes: boolean;
    notifyCount: number;
    listens: Map<string, boolean>;
    locks: Map<string, Map<LockMode, number>>;
    /** what the transaction had captured for logical replication */
    replication: { changes: number; bytes: number };
  }>;
};
type Portal = {
  name: string;
  prepared: Prepared;
  params: BindValue[];
  resultFormats: number[];
  /** The client described this portal, so the formats it read there are the ones it expects. */
  described?: boolean;
  /** Set once executed (by Describe or Execute); rows are handed out from `cursor`. */
  outcome?: Outcome;
  cursor: number;
};

type CopyIn = {
  stmt: CopyStmt;
  sql: string;
  database: Database;
  workspace: boolean;
  /** Durable mode, outside a transaction block: takes the committed COPY back out of memory. */
  undo: (() => void) | null;
  buffer: string;
  decoder: TextDecoder;
  rowCount: number;
  headerPending: boolean;
  loggedData: string;
  /** Logical replication: the table state the COPY started from, while a slot captures changes. */
  replicaBefore: DatabaseState | null;
  replicaMark: { changes: number; bytes: number };
};

const SET_TRANSACTION_SNAPSHOT = /^set\s+transaction\s+snapshot\s+'((?:[^']|'')*)'\s*$/i;
/** `system_identifier` IDENTIFY_SYSTEM reports (a cluster's is fixed at initdb). */
const SYSTEM_IDENTIFIER = "7400000000000000001";

export type ServerFaults = {
  /** Destroy the socket of the next connection that runs a statement inside a transaction block. */
  dropConnection?: boolean;
  /** Hold the next statement this long before it runs. */
  delayStatementMs?: number;
  /** Fail the next COMMIT with this SQLSTATE (`40001` serialization failure) after rolling back. */
  failCommit?: string;
  /**
   * Drop the socket after the next successful explicit COMMIT, before CommandComplete.
   * Use true for any session or match all supplied fields. See faultState().lastDroppedCommitAck.
   */
  dropCommitAck?: true | { pid?: number; applicationName?: string };
  /**
   * Interrupt the next `CREATE INDEX CONCURRENTLY` / `REINDEX ... CONCURRENTLY` with this SQLSTATE
   * (`57014` canceled, `40P01` deadlock). The index it was building stays in the catalog, invalid.
   */
  failConcurrentIndexBuild?: string;
};

export type ServerFaultState = ServerFaults & {
  /** Last successful commit whose acknowledgement was dropped, retained until clearFaults(). */
  lastDroppedCommitAck?: { pid: number; applicationName: string };
};

/** Where a logged statement was: a simple `Query`, or the extended-protocol message that ran or failed it. */
export type ServerLogPhase = "simple" | "parse" | "bind" | "describe" | "execute";

export type ServerLog = {
  pid: number;
  sql: string;
  durationMs: number;
  /** `ok`, or the SQLSTATE of the error. */
  status: string;
  /** The protocol step: a statement that fails at Parse or Bind is logged there, as the client sees it fail. */
  phase: ServerLogPhase;
  /** The `ErrorResponse` message the client received, when `status` is not `ok`. */
  message?: string;
  /** Rows returned or affected, when `status` is `ok`. */
  rowCount?: number;
  /** Bound parameter values of an extended-protocol statement; only with the `logParams` option. */
  params?: readonly BindValue[];
};

/** Errors already reported to `onLog`, so an outer protocol step does not log them twice. */
const loggedErrors = new WeakSet<object>();

/** Trusted host-only state. Never accept checkpoints from a wire client. */
export type WireSleep = {
  resume?: string;
  idle(checkpoint: string): void;
};
type IdleState = {
  version: 1;
  database: string;
  pid: number;
  secret: number;
  user: string;
  settings: [string, string][];
  removed: string[];
  defaults: [string, string][];
  prepared: Prepared[];
  sequences: [string, string][];
  last: DatabaseState["lastSequence"];
};
export type ConnectionOptions = {
  sleep?: WireSleep;
  /** Require SCRAM-SHA-256 with this password; omitted means trust (AuthenticationOk). */
  password?: string;
  /** The server's per-role SCRAM verifiers, so PBKDF2 runs once per role rather than per connection. */
  scramCredentials?: ScramCredentialStore;
  serverVersion: string;
  parameters: Record<string, string>;
  faults: ServerFaultState;
  onLog?: (entry: ServerLog) => void;
  /** Include bound parameter values in `onLog` entries (they may be large). */
  logParams?: boolean;
  /** `onStatement` observers (#898), each with its threshold; told about the same statements as `onLog`. */
  statementObservations?: readonly StatementObservation[];
  /**
   * When set, a startup packet that names a different database is fatal `3D000`.
   * Unset accepts any database name.
   */
  database?: string;
  /** Both ends of the client's TCP socket; null (or absent) without one. */
  addresses?: SocketAddresses | null;
};

const stripLeadingSqlComments = (sql: string): string => {
  let i = 0;
  const len = sql.length;
  while (i < len) {
    const ch = sql.charCodeAt(i);
    if (ch <= 32) {
      i++;
      continue;
    }
    if (ch === 45 && i + 1 < len && sql.charCodeAt(i + 1) === 45) {
      const nl = sql.indexOf("\n", i + 2);
      i = nl < 0 ? len : nl + 1;
      continue;
    }
    if (ch === 47 && i + 1 < len && sql.charCodeAt(i + 1) === 42) {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sql.charCodeAt(i) === 47 && i + 1 < len && sql.charCodeAt(i + 1) === 42) {
          depth++;
          i += 2;
        } else if (sql.charCodeAt(i) === 42 && i + 1 < len && sql.charCodeAt(i + 1) === 47) {
          depth--;
          i += 2;
        } else i++;
      }
      continue;
    }
    break;
  }
  return sql.slice(i).trimEnd();
};

const normalizeWireSql = (sql: string): string => {
  const stripped = stripLeadingSqlComments(sql);
  return stripped.endsWith(";") ? stripped.slice(0, -1).trimEnd() : stripped;
};

const TX_CONTROL = /^(begin|start\s+transaction|commit|end|rollback|abort|savepoint|release)\b/i;
const COMMIT = /^(commit|end)\b/i;
const LISTEN = /^listen\s+("?)([A-Za-z_][\w$]*)\1\s*$/i;
const UNLISTEN = /^unlisten\s+(\*|"?[A-Za-z_][\w$]*"?)\s*$/i;
const NOTIFY = /^notify\s+("?)([A-Za-z_][\w$]*)\1\s*(?:,\s*'((?:[^']|'')*)')?\s*$/i;
const RETURNS_ROWS = /^(select|with|values|show|table|explain|fetch)\b/i;
const CLUSTER_DDL = /^(create|drop|alter)\s+database\b/i;
/** `ALTER DATABASE d SET / RESET`: the database's defaults, which the engine records (pg_db_role_setting). */
const ALTER_DATABASE_SETTING = /^alter\s+database\s+(?:"(?:[^"]|"")+"|[A-Za-z_][A-Za-z0-9_$]*)\s+(?:set|reset)\b/i;
const isClusterDdl = (text: string): boolean => CLUSTER_DDL.test(text) && !ALTER_DATABASE_SETTING.test(text);
const IDENT = '(?:"((?:[^"]|"")+)"|([A-Za-z_][A-Za-z0-9_$]*))';
const DROP_DATABASE = new RegExp(
  `^drop\\s+database\\s+(if\\s+exists\\s+)?${IDENT}(?:\\s+with\\s*\\(\\s*force\\s*\\))?\\s*$`,
  "i",
);
const RENAME_DATABASE = new RegExp(`^alter\\s+database\\s+${IDENT}\\s+rename\\s+to\\s+${IDENT}\\s*$`, "i");

const identifier = (quoted: string | undefined, plain: string | undefined): string =>
  quoted === undefined ? (plain as string).toLowerCase() : quoted.replaceAll('""', '"');

/** Text form of a literal or bound parameter, matching the row-lock identity. */
const lockLiteral = (expr: Expr | undefined, params: readonly BindValue[]): string | null | undefined => {
  if (!expr) return undefined;
  switch (expr.type) {
    case "null_lit":
      return null;
    case "string_lit":
      return expr.value;
    case "bool_lit":
      return expr.value ? "t" : "f";
    case "number_lit":
      return expr.raw.replace(/^\+/, "");
    case "param": {
      const value = params[expr.index - 1];
      if (value === undefined) return undefined;
      const typed = bindValueToTyped(value, expr.index - 1);
      if (typed.v === null) return null;
      return datumText(typed.t, typed.v, UTC_OUTPUT);
    }
    default:
      return undefined;
  }
};

/** The rows a LIMIT or OFFSET counts: `none` without one, undefined when only the engine can tell. */
const rowCountOf = (expr: Expr | null, params: readonly BindValue[], none: number): number | undefined => {
  if (!expr) return none;
  const text = lockLiteral(expr, params);
  if (text === null) return none;
  return text !== undefined && /^\d+$/.test(text) ? Number(text) : undefined;
};

const TYPLEN: Record<string, number> = {
  bool: 1,
  int2: 2,
  int4: 4,
  int8: 8,
  oid: 4,
  float4: 4,
  float8: 8,
  date: 4,
  time: 8,
  timestamp: 8,
  timestamptz: 8,
  uuid: 16,
  macaddr: 6,
};

const pgError = (category: "internal" | "syntax", message: string, code: string) =>
  new PostgresError(category, message, code);

/** ErrorResponse fields for an engine error, with what the message names (constraint, table, column). */
const errorFields = (error: unknown): ErrorFields => {
  if (isPostgresError(error)) {
    const message = error.message;
    const fields: ErrorFields = { code: error.sqlState, message };
    const constraint = /constraint "([^"]+)"/.exec(message)?.[1];
    const table = /(?:relation|table) "([^"]+)"/.exec(message)?.[1];
    const column = /column "([^"]+)"/.exec(message)?.[1];
    if (constraint) fields.constraint = constraint;
    if (table) fields.table = table;
    if (column) fields.column = column;
    // DETAIL / HINT an engine error carries (publications and replication set them)
    const { detail, hint } = error as { detail?: unknown; hint?: unknown };
    if (typeof detail === "string") fields.detail = detail;
    if (typeof hint === "string") fields.hint = hint;
    return fields;
  }
  if (error instanceof ProtocolError) return { code: "08P01", message: error.message, severity: "FATAL" };
  return { code: "XX000", message: error instanceof Error ? error.message : String(error) };
};

const commandTag = (result: TextResultSet): string => {
  const command = result.command;
  if (command === "INSERT") return `INSERT 0 ${result.rowCount}`;
  if (["SELECT", "UPDATE", "DELETE", "MOVE", "FETCH", "COPY", "MERGE"].includes(command))
    return `${command} ${result.rowCount}`;
  return command;
};

/** set_config is a SELECT with session side effects. */
const setsSessionConfig = (node: unknown): boolean => {
  if (Array.isArray(node)) return node.some(setsSessionConfig);
  if (typeof node !== "object" || node === null) return false;
  const call = node as { type?: string; name?: string[] };
  if (call.type === "func" && call.name?.at(-1) === "set_config") return true;
  return Object.values(node).some(setsSessionConfig);
};
const mutatesDatabase = (sql: string): boolean =>
  parseSql(sql).some(
    (stmt) =>
      !["select", "show", "explain", "transaction", "no_op"].includes(stmt.type) ||
      (stmt.type === "select" && setsSessionConfig(stmt)),
  );

/** Statements that cannot change what a snapshot of the database holds. */
const NEVER_WRITES = new Set(["show", "set", "reset", "transaction", "no_op", "prepare", "deallocate"]);
const WRITE_NODES = new Set(["insert", "update", "delete", "merge"]);

/**
 * Whether a query tree holds a data-modifying statement, or names something that can run one:
 * a sequence function, a user-defined function, or a view (whose definition may call either).
 */
const containsWrite = (db: Database, node: unknown): boolean => {
  if (Array.isArray(node)) return node.some((item) => containsWrite(db, item));
  if (typeof node !== "object" || node === null) return false;
  const { type, name } = node as { type?: unknown; name?: unknown };
  if (typeof type === "string" && WRITE_NODES.has(type)) return true;
  if (Array.isArray(name)) {
    const named = String(name.at(-1)).toLowerCase();
    if (named === "nextval" || named === "setval") return true;
    for (const schema of db.state.schemas.values()) {
      if (schema.functions.has(named) || schema.views.has(named)) return true;
    }
  }
  return Object.values(node).some((value) => containsWrite(db, value));
};

/**
 * Whether an autocommit statement may have committed a change that durable mode has to persist.
 * Erring towards yes costs one snapshot encode: an image equal to the persisted one is not rewritten.
 */
const mayCommitWrite = (db: Database, sql: string): boolean => {
  let statements: ReturnType<typeof parseSql>;
  try {
    statements = parseSql(sql);
  } catch {
    return false;
  }
  return statements.some((stmt) => {
    if (NEVER_WRITES.has(stmt.type)) return false;
    const reads =
      stmt.type === "select" || stmt.type === "explain" || (stmt.type === "copy" && stmt.direction === "to");
    return !reads || containsWrite(db, stmt);
  });
};

/**
 * Column layout of `INSERT`/`UPDATE`/`DELETE ... RETURNING`, without running the write.
 * `RETURNING *` is the target table. A qualifier that is not that table is left undescribed.
 */
function returningShape(db: Database, sql: string): TextResultSet | null {
  let statements: ReturnType<typeof parseSql>;
  try {
    statements = parseSql(sql);
  } catch {
    return null;
  }
  const stmt = statements.length === 1 ? statements[0] : undefined;
  if (!stmt || (stmt.type !== "insert" && stmt.type !== "update" && stmt.type !== "delete")) return null;
  const targets = stmt.returning;
  if (!targets || targets.length === 0) return null;
  const table = db.state.findTable(stmt.table);
  if (!table) return null;
  const label = stmt.alias ?? table.name;
  const columns: string[] = [];
  const columnTypes: string[] = [];
  for (const target of targets) {
    if (target.expr.type === "star") {
      const qualifier = target.expr.table?.at(-1);
      if (qualifier !== undefined && qualifier !== label && qualifier !== table.name) return null;
      for (const column of table.columns) {
        columns.push(column.name);
        columnTypes.push(column.type.id);
      }
      continue;
    }
    if (target.expr.type === "colref") {
      const name = target.expr.parts.at(-1) ?? "?column?";
      const column = table.columns.find((item) => item.name === name);
      columns.push(target.alias ?? name);
      columnTypes.push(column?.type.id ?? "text");
      continue;
    }
    columns.push(target.alias ?? inferColumnName(target.expr));
    columnTypes.push("text");
  }
  if (columns.length === 0) return null;
  const command = stmt.type === "insert" ? "INSERT" : stmt.type === "update" ? "UPDATE" : "DELETE";
  return { columns, columnTypes, rows: [], rowCount: 0, command };
}

/**
 * One client connection: the protocol state machine over the shared {@link Cluster}.
 * Statements run one at a time per connection; between connections the cluster decides.
 */
export class Connection implements Session {
  readonly pid: number;
  readonly secret: number;
  waitingForTurn: Session["waitingForTurn"] = null;
  waitingForLock: string | null = null;
  pendingNotifies: { channel: string; payload: string }[] = [];
  database: Database;
  databaseName: string;

  private readonly frames = new FrameParser();
  private readonly inbox: FrontendMessage[] = [];
  private pumping = false;
  private started = false;
  private scram: ScramServer | null = null;
  private user = "postgres";
  /** After an error inside a transaction block: `25P02` until ROLLBACK (`E` in ReadyForQuery). */
  private aborted = false;
  /** A query is in flight (a CancelRequest applies to it). */
  private busy = false;
  private cancelled = false;
  /** Extended protocol: an error was sent, so messages are ignored until Sync. */
  private skipUntilSync = false;
  private readonly prepared = new Map<string, Prepared>();
  private readonly portals = new Map<string, Portal>();
  private readonly notifications: Uint8Array[] = [];
  private copyIn: CopyIn | null = null;
  private copyDrain = false;
  /** This session's retained transaction snapshot and concrete writes. */
  private transaction: TransactionWorkspace | null = null;
  private closed = false;
  private statementSequences: Array<{ oid: number; value: bigint }> = [];
  private sequenceCursor = 0;
  nextSequenceValue(sequence: import("../storage/database-state.ts").SequenceData, allocate: () => bigint): bigint {
    const at = this.sequenceCursor++;
    const cached = this.statementSequences[at];
    if (cached?.oid === sequence.oid) return cached.value;
    const value = allocate();
    this.statementSequences[at] = { oid: sequence.oid, value };
    return value;
  }
  private pendingIndex: { schema: string; name: string } | null = null;
  indexBuild?: IndexBuildProgress;
  private statementDeadline: number | null = null;
  private sequenceCurrval = new Map<string, bigint>();
  private lastSequence: DatabaseState["lastSequence"] = null;
  private sqlPrepared = new Map<string, PreparedStatement>();
  private hypotheticalIndexes = new Map<number, IndexMeta>();
  private pendingListens = new Map<string, boolean>();
  /** This session's settings. They stand in for the database's own around each of its engine calls. */
  private settings = new Map<string, string>();
  /** This session's open SQL cursors (DECLARE ... WITH HOLD outlives its transaction). */
  private cursors = new Map<string, CursorData>();
  /** What `RESET` returns to: the database's settings at connect, then the startup packet's. */
  private settingDefaults: ReadonlyMap<string, string> = new Map();
  /** Durable commits that are persisted and not yet acknowledged on the socket. */
  private readonly unacknowledged: DurableCommit[] = [];
  /** A commit of this session is being persisted; it still owns the statement turn. */
  private persisting: Promise<void> | null = null;
  /** Changes captured for logical replication in the open transaction, logged when it commits. */
  replicationBuffer = new ReplicationBuffer();
  /** The xid of the transaction block that just committed, for its replicated Begin message. */
  private committedXid: number | null = null;
  /** `replication=database` in the startup packet: a walsender that also runs SQL. */
  private replicationMode = false;
  /** START_REPLICATION is streaming over CopyBoth. */
  private walsender: WalSender | null = null;

  /** An explicit transaction block of this session is open and has written. */
  hasOpenWrites(): boolean {
    return this.transaction?.writes ?? false;
  }

  constructor(
    private readonly socket: StreamSocket,
    private readonly cluster: Cluster,
    private readonly options: ConnectionOptions,
  ) {
    this.database = cluster.db;
    this.databaseName = cluster.defaultDatabaseName;
    const saved: unknown = options.sleep?.resume ? JSON.parse(options.sleep.resume) : undefined;
    let validated: IdleState | undefined;
    if (saved !== undefined) {
      const isRec = (v: unknown): v is Record<string, unknown> =>
        v !== null && typeof v === "object" && !Array.isArray(v);
      const allowedKeys = new Set([
        "version",
        "database",
        "pid",
        "secret",
        "user",
        "settings",
        "removed",
        "defaults",
        "prepared",
        "sequences",
        "last",
      ]);
      const isPairArray = (v: unknown): v is [string, string][] =>
        Array.isArray(v) &&
        v.every(
          (item) =>
            Array.isArray(item) && item.length === 2 && typeof item[0] === "string" && typeof item[1] === "string",
        );
      const isLastValid = (v: unknown): v is DatabaseState["lastSequence"] =>
        v === null ||
        (isRec(v) && Object.keys(v).length === 2 && typeof v.schema === "string" && typeof v.name === "string");
      const isPreparedArray = (v: unknown): v is Prepared[] =>
        Array.isArray(v) &&
        v.every((item) => isRec(item) && typeof item.name === "string" && typeof item.sql === "string");
      if (
        !isRec(saved) ||
        Object.keys(saved).some((k) => !allowedKeys.has(k)) ||
        saved.version !== 1 ||
        typeof saved.database !== "string" ||
        !Number.isSafeInteger(saved.pid) ||
        !Number.isSafeInteger(saved.secret) ||
        typeof saved.user !== "string" ||
        !isPairArray(saved.settings) ||
        !Array.isArray(saved.removed) ||
        !saved.removed.every((item) => typeof item === "string") ||
        !isPairArray(saved.defaults) ||
        !isPreparedArray(saved.prepared) ||
        !isPairArray(saved.sequences) ||
        !isLastValid(saved.last)
      )
        throw Error("Invalid wire checkpoint");
      validated = saved as unknown as IdleState;
    }
    this.pid = validated?.pid ?? cluster.newPid();
    this.secret = validated?.secret ?? crypto.getRandomValues(new Int32Array(1))[0]!;
    if (validated) {
      const targetDb = this.cluster.getDatabase(validated.database);
      if (
        !targetDb ||
        (this.options.database !== undefined && validated.database !== this.options.database) ||
        cluster.sessions.has(this.pid)
      )
        throw Error("Invalid wire checkpoint");
      this.database = targetDb;
      this.databaseName = validated.database;
      this.user = validated.user;
      const defaults = new Map(this.database.state.settings);
      for (const [key, value] of validated.defaults) defaults.set(key, value);
      this.settingDefaults = defaults;
      this.settings = new Map([...defaults, ...validated.settings]);
      for (const key of validated.removed) this.settings.delete(key);
      for (const item of validated.prepared) this.prepared.set(item.name, item);
      for (const [key, value] of validated.sequences) this.sequenceCurrval.set(key, BigInt(value));
      this.lastSequence = validated.last;
      this.started = true;
      this.frames.resume();
    }
    cluster.sessions.set(this.pid, this);
    socket.on("data", (chunk: Uint8Array) => this.receive(chunk));
    socket.on("close", () => this.dispose());
    socket.on("error", () => this.dispose());
  }

  private receive(chunk: Uint8Array): void {
    let messages: FrontendMessage[];
    try {
      messages = this.frames.push(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
    } catch (error) {
      this.write(backend.errorResponse(errorFields(error)));
      this.socket.end();
      return;
    }
    this.inbox.push(...messages);
    if (!this.pumping) void this.pump();
  }

  private async pump(): Promise<void> {
    this.pumping = true;
    try {
      while (this.inbox.length > 0 && !this.closed) {
        const next = this.inbox.shift() as FrontendMessage;
        await this.handle(next);
      }
      if (this.options.sleep) this.saveIdle(this.options.sleep);
    } finally {
      this.pumping = false;
    }
  }

  // Never replay SQL, orphan a lock, or discard an in-flight protocol frame.
  private saveIdle(host: WireSleep) {
    if (
      !this.started ||
      this.closed ||
      this.replicationMode ||
      !this.frames.atBoundary ||
      this.busy ||
      this.aborted ||
      this.skipUntilSync ||
      this.copyIn ||
      this.copyDrain ||
      this.transaction ||
      this.portals.size ||
      this.cursors.size ||
      this.sqlPrepared.size ||
      this.hypotheticalIndexes.size ||
      this.pendingListens.size ||
      this.pendingNotifies.length ||
      this.notifications.length ||
      this.unacknowledged.length ||
      this.persisting ||
      this.waitingForTurn ||
      this.waitingForLock ||
      this.indexBuild ||
      this.pendingIndex ||
      this.prepared.size > 32 ||
      this.sequenceCurrval.size > 32
    )
      return;
    for (const listeners of this.cluster.listeners.values()) if (listeners.has(this)) return;
    for (const holds of this.cluster.locks.values()) if (holds.some((h) => h.session === this)) return;
    const state: IdleState = {
      version: 1,
      database: this.databaseName,
      pid: this.pid,
      secret: this.secret,
      user: this.user,
      settings: [...this.settings].filter(([key, value]) => this.settingDefaults.get(key) !== value),
      removed: [...this.settingDefaults.keys()].filter((key) => !this.settings.has(key)),
      defaults: [...this.settingDefaults].filter(([key, value]) => this.database.state.settings.get(key) !== value),
      // Includes the unnamed statement: nearly every driver leaves one behind, and may Bind it again.
      prepared: [...this.prepared.values()],
      sequences: [...this.sequenceCurrval].map(([key, value]) => [key, String(value)]),
      last: this.lastSequence,
    };
    host.idle(JSON.stringify(state));
  }

  private write(bytes: Uint8Array): void {
    if (!this.closed) this.socket.write(bytes);
  }

  private dispose(): void {
    if (this.closed) return;
    this.closed = true;
    this.walsender?.stop();
    this.walsender = null;
    if (this.transaction) this.endTransaction(false);
    // An interrupted COPY began its engine transaction with this session's settings in place.
    const copy = this.copyIn;
    if (copy && !copy.workspace && copy.database.transactions.inTransaction) {
      this.inSession(copy.database, () => copy.database.transactions.rollback());
    }
    // A commit being persisted is rolled back or acknowledged before the session gives up its turn.
    if (this.persisting) void this.persisting.then(() => this.cluster.drop(this));
    else this.cluster.drop(this);
  }

  /**
   * Run engine work with this session's settings in place of the database's own, so one
   * connection's `SET` never reaches another. Whatever the work leaves behind is the session's.
   */
  private inSession<T>(db: Database, fn: () => T): T {
    const state = db.state;
    const shared = {
      settings: state.settings,
      defaults: state.settingDefaults,
      cursors: state.cursors,
      currval: state.sequenceCurrval,
      last: state.lastSequence,
      prepared: state.prepared,
      hypothetical: state.hypotheticalIndexes,
    };
    state.settings = this.settings;
    state.settingDefaults = this.settingDefaults;
    state.cursors = this.cursors;
    state.sequenceCurrval = this.sequenceCurrval;
    state.lastSequence = this.lastSequence;
    state.prepared = this.sqlPrepared;
    state.hypotheticalIndexes = this.hypotheticalIndexes;
    try {
      return fn();
    } finally {
      this.settings = state.settings;
      this.cursors = state.cursors;
      this.sequenceCurrval = state.sequenceCurrval;
      this.lastSequence = state.lastSequence;
      this.sqlPrepared = state.prepared;
      this.hypotheticalIndexes = state.hypotheticalIndexes;
      state.settings = shared.settings;
      state.settingDefaults = shared.defaults;
      state.cursors = shared.cursors;
      state.sequenceCurrval = shared.currval;
      state.lastSequence = shared.last;
      state.prepared = shared.prepared;
      state.hypotheticalIndexes = shared.hypothetical;
    }
  }

  /** Terminate from the server side (close, or the drop-connection fault). */
  destroy(): void {
    this.socket.destroy();
    this.dispose();
  }

  queueNotification(pid: number, channel: string, payload: string): void {
    this.notifications.push(backend.notificationResponse(pid, channel, payload));
    if (!this.busy && !this.inTransaction) this.flushNotifications();
  }

  private flushNotifications(): void {
    if (this.inTransaction) return;
    for (const bytes of this.notifications.splice(0)) this.write(bytes);
  }

  /** A CancelRequest with this connection's key: the query in flight fails with `57014`. */
  cancel(): void {
    if (!this.busy) return;
    this.cancelled = true;
    const error = pgError("internal", "canceling statement due to user request", "57014");
    this.cluster.cancelWait(this, error);
  }

  /** pg_terminate_backend from another session (or this one): FATAL 57P01, and the connection ends. */
  terminate(): void {
    this.cluster.cancelWait(this, pgError("internal", "terminating connection due to administrator command", "57P01"));
    this.fatal("57P01", "terminating connection due to administrator command");
  }

  activityState(): string {
    if (this.busy) return "active";
    if (this.aborted) return "idle in transaction (aborted)";
    return this.transaction ? "idle in transaction" : "idle";
  }

  applicationName(): string {
    return this.settings.get("application_name") ?? "";
  }

  socketAddresses(): SocketAddresses | null {
    return this.options.addresses ?? null;
  }

  // --- startup ------------------------------------------------------------------------------

  private async handle(message: FrontendMessage): Promise<void> {
    if (message.kind === "ssl" || message.kind === "gssenc") {
      this.write(backend.no());
      return;
    }
    if (message.kind === "cancel") {
      const target = this.cluster.sessions.get(message.pid) as Connection | undefined;
      if (target && target.secret === message.key) target.cancel();
      this.socket.end();
      return;
    }
    if (message.kind === "startup") {
      this.startup(message.protocol, message.parameters);
      return;
    }
    if (!this.started) {
      if (message.type === "p") {
        this.authenticate(message.body);
        return;
      }
      this.fatal("08P01", "expected startup or password message");
      return;
    }
    if (this.walsender && message.kind === "typed") {
      this.handleWalsender(this.walsender, message.type, message.body);
      return;
    }
    if (this.copyIn && message.kind === "typed") {
      await this.handleCopyIn(message.type, message.body);
      return;
    }
    if (this.copyDrain && message.kind === "typed") {
      if (message.type === "c" || message.type === "f") {
        this.copyDrain = false;
        this.readyForQuery();
      } else if (message.type === "X") {
        this.socket.end();
        this.dispose();
      }
      return;
    }
    if (this.skipUntilSync && message.type !== "S" && message.type !== "X") return;
    try {
      switch (message.type) {
        case "Q":
          await this.query(message.body.cstring());
          return;
        case "P":
          await this.parse(message.body);
          return;
        case "B":
          this.bind(message.body);
          return;
        case "D":
          await this.describe(message.body);
          return;
        case "E":
          await this.executePortal(message.body);
          return;
        case "C":
          this.close(message.body);
          return;
        case "H":
          return;
        case "S":
          this.sync();
          return;
        case "X":
          this.socket.end();
          this.dispose();
          return;
        default:
          this.fatal("08P01", `unsupported frontend message type ${JSON.stringify(message.type)}`);
      }
    } catch (error) {
      this.write(backend.errorResponse(errorFields(error)));
      this.skipUntilSync = true;
    }
  }

  private fatal(code: string, message: string, extra: { detail?: string; hint?: string } = {}): void {
    this.write(backend.errorResponse({ severity: "FATAL", code, message, ...extra }));
    this.socket.end();
    this.dispose();
  }

  private startup(protocol: number, parameters: Record<string, string>): void {
    if (protocol >> 16 !== PROTOCOL_3_0 >> 16) {
      this.fatal("0A000", `unsupported frontend protocol ${protocol >> 16}.${protocol & 0xffff}: server supports 3.0`);
      return;
    }
    this.user = parameters.user ?? "postgres";
    // `replication=database` opens a logical walsender (which also runs SQL); the packet's other
    // parameters are run-time settings, so the option is taken out before they are applied.
    if (parameters.replication !== undefined) {
      const { replication, ...settings } = parameters;
      parameters = settings;
      const mode = replication.toLowerCase();
      if (mode === "database") this.replicationMode = true;
      else if (["true", "on", "yes", "1"].includes(mode)) {
        this.fatal("0A000", "physical replication is not supported by this server", {
          hint: 'Connect with "replication=database" for logical replication.',
        });
        return;
      } else if (!["false", "off", "no", "0"].includes(mode)) {
        this.fatal("22023", `invalid value for parameter "replication": "${replication}"`, {
          hint: 'Valid values are: "false", 0, "true", 1, "database".',
        });
        return;
      }
    }
    const requested = parameters.database && parameters.database.length > 0 ? parameters.database : this.user;
    const database = this.cluster.getDatabase(requested);
    if (!database || (this.options.database !== undefined && requested !== this.options.database)) {
      this.fatal("3D000", `database "${requested}" does not exist`);
      return;
    }
    this.database = database;
    this.databaseName = requested;
    this.startupParameters = parameters;
    if (this.options.password !== undefined) {
      this.scram = new ScramServer(this.options.password, this.user, this.options.scramCredentials);
      this.write(backend.authenticationSASL(["SCRAM-SHA-256"]));
      return;
    }
    this.ready(parameters);
  }

  private authenticate(body: ByteReader): void {
    if (!this.scram) {
      this.fatal("08P01", "unexpected password message");
      return;
    }
    if (!this.scramStarted) {
      const mechanism = body.cstring();
      const length = body.i32();
      const clientFirst = utf8.decode(body.take(length));
      const serverFirst = mechanism === "SCRAM-SHA-256" ? this.scram.first(clientFirst) : null;
      if (serverFirst === null) {
        this.fatal("28000", `SASL authentication with ${mechanism} is not supported or malformed`);
        return;
      }
      this.scramStarted = true;
      this.write(backend.authenticationSASLContinue(serverFirst));
      return;
    }
    const serverFinal = this.scram.final(utf8.decode(body.rest()));
    if (serverFinal === null) {
      this.fatal("28P01", `password authentication failed for user "${this.user}"`);
      return;
    }
    this.write(backend.authenticationSASLFinal(serverFinal));
    this.ready(this.startupParameters);
  }

  private scramStarted = false;
  private startupParameters: Record<string, string> = {};

  private ready(parameters: Record<string, string>): void {
    this.startupParameters = parameters;
    if (this.scram && !this.scramStarted) return;
    this.write(backend.authenticationOk());
    if (this.replicationMode) {
      const role = findRole(this.database.state, this.user);
      if (role && !role.superuser && !role.replication) {
        this.fatal("42501", "permission denied to start WAL sender", {
          // Joined at runtime: the portability gate greps the bundle for the token "process" plus a dot,
          // and this wire chunk is shared with the portable entry (#1262).
          detail: ['Only roles with the "REPLICATION" attribute may start a WAL sender process', "."].join(""),
        });
        return;
      }
    }
    // PostgreSQL applies the packet's run-time parameters after authentication: the `options`
    // switches, then the parameters sent by name. A bad one ends the connection with FATAL.
    const settings = new Map(this.database.state.settings);
    const loginRole = this.database.state.catalogExt.roles.get(this.user);
    if (loginRole) settings.set("session_authorization", this.user);
    try {
      const applied = applyStartupSettings(startupSettings(parameters), settings);
      const defaults = new Map([...this.database.state.settings, ...applied]);
      if (loginRole) defaults.set("session_authorization", this.user);
      this.settingDefaults = defaults;
    } catch (error) {
      if (!(error instanceof StartupError)) throw error;
      const { code, message, ...extra } = error.fields;
      this.fatal(code, message, extra);
      return;
    }
    this.settings = settings;
    this.started = true;
    const setting = (name: string, fallback: string): string => settings.get(name) ?? fallback;
    const status: Record<string, string> = {
      server_version: this.options.serverVersion,
      server_encoding: "UTF8",
      client_encoding: setting("client_encoding", "UTF8"),
      application_name: setting("application_name", ""),
      DateStyle: setting("datestyle", "ISO, MDY"),
      IntervalStyle: setting("intervalstyle", "postgres"),
      TimeZone: setting("timezone", "UTC"),
      integer_datetimes: "on",
      standard_conforming_strings: setting("standard_conforming_strings", "on"),
      is_superuser: loginRole ? (loginRole.superuser ? "on" : "off") : "on",
      session_authorization: this.user,
      default_transaction_read_only: setting("default_transaction_read_only", "off"),
      in_hot_standby: "off",
      scram_iterations: "4096",
      ...this.options.parameters,
    };
    for (const [name, value] of Object.entries(status)) this.write(backend.parameterStatus(name, value));
    this.write(backend.backendKeyData(this.pid, this.secret));
    this.write(backend.readyForQuery("I"));
  }

  // --- execution ----------------------------------------------------------------------------

  private get inTransaction(): boolean {
    return this.transaction !== null;
  }

  private status(): "I" | "T" | "E" {
    if (this.aborted) return "E";
    return this.inTransaction ? "T" : "I";
  }

  private readyForQuery(): void {
    this.busy = false;
    this.cancelled = false;
    this.write(backend.readyForQuery(this.status()));
    this.flushNotifications();
  }

  /** Run one statement against the engine, honoring the turn, locks, aborted state and faults. */
  private async execute(
    sql: string,
    params: BindValue[] = [],
    phase: ServerLogPhase = "simple",
    implicit = false,
  ): Promise<Outcome> {
    const text = sql.trim();
    if (text === "") return { empty: true };
    const started = performance.now();
    this.statementSequences = [];
    this.sequenceCursor = 0;
    const timeout = timeoutSettingMs(
      this.transaction?.db.state.getSetting("statement_timeout") ?? this.settings.get("statement_timeout"),
    );
    this.statementDeadline = timeout ? started + timeout : null;
    const notifyCount = this.pendingNotifies.length;
    const explicitTransaction = !implicit && this.inTransaction;
    let outcome: Outcome;
    try {
      outcome = await this.executeInner(text, params);
      this.log(phase, text, params, started, null, outcome.empty ? undefined : outcome.result.rowCount);
    } catch (error) {
      this.pendingNotifies.splice(notifyCount);
      this.cluster.releaseTurn(this);
      if (!this.inTransaction) this.cluster.unlockAll(this, true);
      if (this.inTransaction) this.aborted = true;
      if (isPostgresError(error) && error.sqlState === "40P01") this.cluster.unlockAll(this, true);
      this.log(phase, text, params, started, error);
      throw error;
    } finally {
      this.statementDeadline = null;
      this.indexBuild = undefined;
      this.pendingIndex = null;
    }
    // The transaction is committed (and persisted in durable mode). Lose only the reply.
    if (explicitTransaction && !outcome.empty && outcome.tag === "COMMIT") this.maybeDropCommitAck();
    return outcome;
  }

  private maybeDropCommitAck(): void {
    const { faults } = this.options;
    const rule = faults.dropCommitAck;
    if (!rule || this.closed) return;
    const applicationName = this.applicationName();
    if (rule !== true) {
      if (rule.pid !== undefined && rule.pid !== this.pid) return;
      if (rule.applicationName !== undefined && rule.applicationName !== applicationName) return;
    }
    delete faults.dropCommitAck;
    faults.lastDroppedCommitAck = { pid: this.pid, applicationName };
    this.destroy();
    throw new ConnectionDropped();
  }

  /**
   * Report one statement to `onLog`: its outcome, or the error with the message the client receives.
   * An error is reported once, by the innermost step that saw it.
   */
  private log(
    phase: ServerLogPhase,
    sql: string,
    params: readonly BindValue[],
    started: number,
    error: unknown,
    rowCount?: number,
  ): void {
    const onLog = this.options.onLog;
    const observers = this.options.statementObservations;
    if (!onLog && !observers?.length) return;
    if (error !== null && typeof error === "object") {
      if (loggedErrors.has(error)) return;
      loggedErrors.add(error);
    }
    const durationMs = performance.now() - started;
    if (observers?.length) {
      notifyStatement(
        observers,
        error === null
          ? { sql, durationMs, rows: rowCount ?? 0, pid: this.pid }
          : { sql, durationMs, rows: 0, error, pid: this.pid },
        params,
      );
    }
    if (!onLog) return;
    const fields = error === null ? null : errorFields(error);
    onLog({
      pid: this.pid,
      sql,
      durationMs,
      status: fields ? fields.code : "ok",
      phase,
      ...(fields ? { message: fields.message } : rowCount !== undefined ? { rowCount } : {}),
      ...(this.options.logParams && phase !== "simple" ? { params: params.slice() } : {}),
    });
  }

  private async executeInner(text: string, params: BindValue[]): Promise<Outcome> {
    const wire = normalizeWireSql(text);
    const control = TX_CONTROL.test(wire);
    if (this.aborted && !control) {
      throw pgError(
        "internal",
        "current transaction is aborted, commands ignored until end of transaction block",
        "25P02",
      );
    }
    const listen = LISTEN.exec(wire);
    if (listen) return this.listen(listen[2] as string);
    const unlisten = UNLISTEN.exec(wire);
    if (unlisten) return this.unlisten((unlisten[1] as string).replaceAll('"', ""));
    const notify = NOTIFY.exec(wire);
    if (notify) {
      this.pendingNotifies.push({ channel: notify[2] as string, payload: (notify[3] ?? "").replaceAll("''", "'") });
      if (!this.inTransaction) this.flushNotifies();
      return command("NOTIFY");
    }
    if (isClusterDdl(wire)) {
      return this.cluster.durability ? this.durableClusterDdl(wire) : this.executeClusterDdl(wire);
    }
    const importSnapshot = SET_TRANSACTION_SNAPSHOT.exec(wire);
    if (importSnapshot) return this.setTransactionSnapshot((importSnapshot[1] as string).replaceAll("''", "'"));
    for (;;) {
      if (this.cancelled) throw pgError("internal", "canceling statement due to user request", "57014");
      if (this.statementDeadline !== null && performance.now() >= this.statementDeadline) throw statementTimeoutError();
      await this.cluster.acquireTurn(this);
      const faults = this.options.faults;
      if (faults.delayStatementMs !== undefined) {
        const ms = faults.delayStatementMs;
        faults.delayStatementMs = undefined;
        await new Promise((resolve) => setTimeout(resolve, ms));
      }
      if (faults.dropConnection && this.inTransaction) {
        faults.dropConnection = undefined;
        this.destroy();
        throw new ConnectionDropped();
      }
      const notifyCount = this.pendingNotifies.length;
      const replicationMark = this.replicationBuffer.mark();
      this.sequenceCursor = 0;
      try {
        const undo = this.durableUndo(wire, control);
        const outcome = this.runStatement(wire, params, control);
        const commit = undo ? await this.persist(wire, [this.database], undo) : null;
        // committed (and persisted): its changes go to the replication log, in commit order
        if (!this.inTransaction) this.publishReplication();
        if (!control && !this.inTransaction) recordTransaction(this.database.state, true);
        this.afterStatement();
        if (commit) await this.cluster.durability?.beforeAcknowledge(commit);
        return outcome;
      } catch (error) {
        this.pendingNotifies.splice(notifyCount);
        this.replicationBuffer.restore(replicationMark);
        if (!this.inTransaction) this.replicationBuffer.clear();
        if (error instanceof LockWait) {
          const key = error.key;
          this.cluster.releaseTurn(this);
          await this.waitForLock(key);
          continue;
        }
        if (!control && !this.inTransaction) recordTransaction(this.database.state, false);
        this.afterStatement();
        throw error;
      }
    }
  }

  /**
   * Durable mode, before a statement that may commit: how to take that commit back out of
   * memory if storage then refuses it. Null when the statement cannot commit a change.
   */
  private durableUndo(text: string, control: boolean): (() => void) | null {
    if (!this.cluster.durability) return null;
    if (control) {
      if (!COMMIT.test(text) || this.aborted || !this.transaction?.writes) return null;
    } else if (this.transaction !== null || !mayCommitWrite(this.database, text)) return null;
    const baseUndo = this.checkpoint(this.database);
    if (!control) return baseUndo;
    const prevSettings = new Map(this.settings);
    const prevCursors = new Map(this.cursors);
    const prevListens = [...this.cluster.listeners.entries()]
      .filter(([, set]) => set.has(this))
      .map(([channel]) => channel);
    return () => {
      baseUndo();
      this.settings = prevSettings;
      this.cursors = prevCursors;
      for (const set of this.cluster.listeners.values()) set.delete(this);
      for (const channel of prevListens) {
        const set = this.cluster.listeners.get(channel) ?? new Set<Session>();
        set.add(this);
        this.cluster.listeners.set(channel, set);
      }
    };
  }

  /** What a transaction's BEGIN captures and its ROLLBACK restores, for a commit already applied. */
  private checkpoint(db: Database): () => void {
    db.state.freezeShared();
    const before = db.state.cloneShallow();
    const prng = db.prng.getState();
    return () => {
      db.state.restoreFrom(before);
      db.prng.setState(prng);
    };
  }

  /**
   * Persist a commit this session just applied, while it still holds the statement turn, so no
   * other session has seen it. Storage refusing it takes the commit back out of memory and
   * fails the statement (`58030`, or `53100` when storage is full); the transaction is gone,
   * as after any failed COMMIT. Resolves to the commit when storage was written.
   */
  private async persist(sql: string, changed: readonly Database[], undo: () => void): Promise<DurableCommit | null> {
    const durability = this.cluster.durability;
    if (!durability) return null;
    let settled = (): void => undefined;
    this.persisting = new Promise<void>((resolve) => {
      settled = resolve;
    });
    try {
      if (!(await durability.persist(changed))) return null;
    } catch (cause) {
      undo();
      this.pendingNotifies.length = 0;
      throw storageFailure(cause);
    } finally {
      this.persisting = null;
      settled();
    }
    const commit = { pid: this.pid, database: this.databaseName, sql };
    this.unacknowledged.push(commit);
    return commit;
  }

  /** The acknowledgement of every persisted commit is on the socket. */
  private async acknowledged(): Promise<void> {
    for (const commit of this.unacknowledged.splice(0)) await this.cluster.durability?.afterAcknowledge(commit);
  }

  /** CREATE / DROP / ALTER DATABASE in durable mode: the catalog change is persisted, or undone. */
  private async durableClusterDdl(text: string): Promise<Outcome> {
    await this.cluster.acquireTurn(this);
    try {
      const catalog = this.cluster.catalog();
      const outcome = this.executeClusterDdl(text);
      const commit = await this.persist(text, [], () => this.cluster.restoreCatalog(catalog));
      this.cluster.releaseTurn(this);
      if (commit) await this.cluster.durability?.beforeAcknowledge(commit);
      return outcome;
    } finally {
      this.cluster.releaseTurn(this);
    }
  }

  private async waitForLock(key: string): Promise<void> {
    const lockMs = timeoutSettingMs(
      this.transaction?.db.state.getSetting("lock_timeout") ?? this.settings.get("lock_timeout"),
    );
    const statementLeft =
      this.statementDeadline === null ? Infinity : Math.max(0, this.statementDeadline - performance.now());
    const delay = Math.min(lockMs || Infinity, statementLeft);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const waiting = this.cluster.waitLock(this, key);
      if (Number.isFinite(delay))
        timer = setTimeout(
          () =>
            this.cluster.cancelWait(
              this,
              statementLeft <= (lockMs || Infinity)
                ? statementTimeoutError()
                : pgError("internal", "canceling statement due to lock timeout", "55P03"),
            ),
          delay,
        );
      await waiting;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /** The engine call itself: statement-atomic, and transaction control handled as the server sees it. */
  private runStatement(text: string, params: BindValue[], control: boolean): Outcome {
    this.takeLock(`transaction:${this.databaseName}:${this.pid}`, "exclusive");
    const faults = this.options.faults;
    if (control && COMMIT.test(text)) {
      if (this.aborted) {
        this.endTransaction(false);
        this.aborted = false;
        return command("ROLLBACK");
      }
      if (faults.failCommit !== undefined) {
        const code = faults.failCommit;
        faults.failCommit = undefined;
        this.endTransaction(false);
        throw pgError("internal", "could not serialize access due to concurrent update", code);
      }
    }
    if (control && this.aborted && /^(rollback|abort)\b/i.test(text) && !/\bto\b/i.test(text)) {
      this.endTransaction(false);
      this.aborted = false;
      return command("ROLLBACK");
    }
    if (control) return this.transactionControl(text);

    const workspace = this.transaction === null ? null : this.openWorkspace(text);
    const db = workspace ?? this.database;
    if (workspace) workspace.prng.setState(this.database.prng.getState());
    try {
      const run = () => {
        this.lockRelations(db, text);
        const before = capture(db.state);
        const result = this.cluster.as(this, () => this.runQuery(db, text, params));
        this.lockChanges(db, before, text);
        return { empty: false as const, result, tag: commandTag(result) };
      };
      // Index commands PostgreSQL refuses in a transaction block (CREATE / DROP INDEX CONCURRENTLY,
      // REINDEX CONCURRENTLY | SCHEMA | DATABASE | SYSTEM) run outside the statement rollback wrapper:
      // a failed concurrent build has to keep the invalid index it leaves in the catalog.
      // DECLARE without WITH HOLD needs a transaction block (each autocommit statement runs in its own)
      if (this.transaction === null && /^\s*declare\b/i.test(text)) {
        const declared = parseSql(text);
        const [only] = declared;
        if (declared.length === 1 && only?.type === "declare_cursor" && !only.hold) {
          throw new PostgresError(
            "transaction_state",
            "DECLARE CURSOR can only be used in transaction blocks",
            "25P01",
          );
        }
      }
      const statements = /\b(concurrently|reindex)\b/i.test(text) ? parseSql(text) : [];
      const refused = statements.map(refusedInTransactionBlock).find((command) => command !== null);
      if (refused && this.transaction !== null) {
        throw new PostgresError("misuse", `${refused} cannot run inside a transaction block`, "25001");
      }
      if (faults.failConcurrentIndexBuild !== undefined && statements.some(leavesInvalidIndexOnFailure)) {
        db.state.faults.concurrentIndexBuild = faults.failConcurrentIndexBuild;
        faults.failConcurrentIndexBuild = undefined;
      }
      // outside a transaction block the statement's own transaction is implicit: a procedure's COMMIT ends it
      const statement = () =>
        refused
          ? run()
          : workspace
            ? db.statementTransaction(run)
            : runInImplicitTransaction(db.state, () => db.statementTransaction(run));
      const previousDeadline = db.state.statementDeadline;
      db.state.statementDeadline = this.statementDeadline;
      // logical replication: the statement's changes are what its tuples replaced (only with a slot)
      const replicaBefore = this.cluster.replication.capturing(this.databaseName) ? capture(db.state) : null;
      if (replicaBefore) takeTruncate(db.state);
      let outcome: Outcome;
      try {
        outcome = workspace ? statement() : this.inSession(db, statement);
      } finally {
        db.state.statementDeadline = previousDeadline;
      }
      if (replicaBefore) {
        captureInto(this.cluster.replication, this.databaseName, this.replicationBuffer, replicaBefore, db.state);
      }
      if (workspace) this.database.prng.setState(workspace.prng.getState());
      if (this.transaction && (mutatesDatabase(text) || containsWrite(db, parseSql(text))))
        this.transaction.writes = true;
      else if (!this.transaction && mayCommitWrite(db, text)) this.cluster.changed(this.databaseName);
      return outcome;
    } finally {
      if (workspace) {
        syncSequences(workspace.state, this.database.state);
        this.copyWorkspaceSession(workspace);
      }
    }
  }

  /** Release the statement turn; transaction-scoped locks live until COMMIT / ROLLBACK. */
  private afterStatement(): void {
    this.cluster.releaseTurn(this);
    if (!this.inTransaction) {
      this.cluster.unlockAll(this, true);
      this.flushNotifies();
    }
  }

  private transactionControl(text: string): Outcome {
    const stmt = parseSql(text)[0];
    if (stmt?.type !== "transaction") throw pgError("syntax", "invalid transaction command", "42601");
    switch (stmt.action) {
      case "begin":
        if (!this.transaction) {
          const db = this.database.branch();
          setDatabaseCatalogContext(db.state, {
            ...this.cluster.catalogContext(this.databaseName),
            allocateOid: () => this.database.state.nextOid(),
            allocateXid: () => this.database.state.allocateXid(),
          });
          db.state.settings = new Map(this.settings);
          db.state.settingDefaults = this.settingDefaults;
          db.state.cursors = copyCursors(this.cursors);
          db.state.prepared = this.sqlPrepared;
          db.state.hypotheticalIndexes = this.hypotheticalIndexes;
          db.state.sequenceCurrval = this.sequenceCurrval;
          db.state.lastSequence = this.lastSequence;
          db.transactions.begin();
          const xid = this.database.state.allocateXid();
          const start = clockMicros(this.database.state.clock) + UNIX_EPOCH_MICROS_FROM_PG;
          db.state.transactionXid = xid;
          db.state.transactionStart = start;
          const base = capture(this.database.state);
          this.transaction = {
            db,
            base,
            refreshed: base,
            xid,
            start,
            savepoints: [],
            writes: false,
            firstSnapshot: false,
            revision: this.cluster.revision(this.databaseName),
          };
          if (stmt.modes?.length) db.prepare(`SET TRANSACTION ${stmt.modes.join(", ")}`).run();
        }
        return command("BEGIN");
      case "commit":
        this.endTransaction(true);
        return command("COMMIT");
      case "rollback":
        this.endTransaction(false);
        return command("ROLLBACK");
      case "savepoint": {
        const tx = this.transaction;
        if (!tx) throw pgError("internal", "SAVEPOINT can only be used in transaction blocks", "25P01");
        tx.db.transactions.savepoint(stmt.savepointName!);
        tx.savepoints.push({
          name: stmt.savepointName!,
          base: tx.base,
          refreshed: tx.refreshed,
          writes: tx.writes,
          notifyCount: this.pendingNotifies.length,
          listens: new Map(this.pendingListens),
          locks: this.cluster.lockSnapshot(this),
          replication: this.replicationBuffer.mark(),
        });
        return command("SAVEPOINT");
      }
      case "release": {
        const index = this.findSavepoint(stmt.savepointName!);
        this.transaction!.db.transactions.releaseSavepoint(stmt.savepointName!);
        this.transaction!.savepoints.splice(index);
        return command("RELEASE");
      }
      case "rollback_to": {
        const index = this.findSavepoint(stmt.savepointName!);
        const tx = this.transaction!,
          savepoint = tx.savepoints[index]!;
        tx.db.transactions.rollbackToSavepoint(stmt.savepointName!);
        tx.base = savepoint.base;
        tx.refreshed = savepoint.refreshed;
        tx.writes = savepoint.writes;
        this.pendingNotifies.splice(savepoint.notifyCount);
        this.pendingListens = new Map(savepoint.listens);
        this.cluster.restoreLocks(this, savepoint.locks);
        this.replicationBuffer.restore(savepoint.replication);
        tx.savepoints.splice(index + 1);
        this.aborted = false;
        return command("ROLLBACK");
      }
    }
  }

  private copyWorkspaceSession(db: Database): void {
    this.sequenceCurrval = db.state.sequenceCurrval;
    this.lastSequence = db.state.lastSequence;
    this.sqlPrepared = db.state.prepared;
    this.hypotheticalIndexes = db.state.hypotheticalIndexes;
  }

  private endTransaction(commit: boolean): void {
    const tx = this.transaction;
    if (!tx) return;
    try {
      if (commit) {
        if (
          tx.writes &&
          tx.db.state.getSetting("transaction_isolation") === "serializable" &&
          tx.revision !== this.cluster.revision(this.databaseName)
        )
          throw serializationFailure(true);
        // Refresh before deferred checks, then commit the actual tuples which RETURNING already described.
        this.refresh(tx);
        // deferred triggers and ON COMMIT actions change tuples too
        const replicaBefore = this.cluster.replication.capturing(this.databaseName) ? capture(tx.db.state) : null;
        if (replicaBefore) takeTruncate(tx.db.state);
        this.cluster.as(this, () => tx.db.transactions.commit());
        if (replicaBefore) {
          captureInto(this.cluster.replication, this.databaseName, this.replicationBuffer, replicaBefore, tx.db.state);
        }
        const merged = mergeWorkspace(tx.base, tx.db.state, this.database.state);
        this.database.state.restoreFrom(merged);
        this.committedXid = tx.xid;
        this.settings = tx.db.state.settings;
        this.cursors = tx.db.state.cursors;
        if (tx.writes) this.cluster.changed(this.databaseName);
        this.applyListens();
      } else tx.db.transactions.rollback();
    } catch (error) {
      commit = false;
      if (tx.db.transactions.inTransaction) tx.db.transactions.rollback();
      throw error;
    } finally {
      recordTransaction(this.database.state, commit);
      this.copyWorkspaceSession(tx.db);
      tx.db.close();
      this.transaction = null;
      if (!commit) {
        this.pendingNotifies.length = 0;
        this.replicationBuffer.clear();
        this.committedXid = null;
      }
      this.pendingListens.clear();
    }
  }

  /** Log what this session's committed transaction captured, as one replicated transaction. */
  private publishReplication(): void {
    const xid = this.committedXid;
    this.committedXid = null;
    this.cluster.replication.commit(this.databaseName, this.replicationBuffer, xid);
  }

  /**
   * `SET TRANSACTION SNAPSHOT 'id'` (https://www.postgresql.org/docs/18/sql-set-transaction.html):
   * the transaction sees the database as a snapshot CREATE_REPLICATION_SLOT exported, so an
   * initial copy matches the slot's consistent point.
   */
  private setTransactionSnapshot(id: string): Outcome {
    const tx = this.transaction;
    if (!tx) throw pgError("internal", "SET TRANSACTION can only be used in transaction blocks", "25P01");
    if (tx.firstSnapshot) {
      throw pgError("internal", "SET TRANSACTION SNAPSHOT must be called before any query", "25001");
    }
    const isolation = tx.db.state.getSetting("transaction_isolation");
    if (isolation !== "repeatable read" && isolation !== "serializable") {
      throw new PostgresError(
        "feature_not_supported",
        "a snapshot-importing transaction must have isolation level SERIALIZABLE or REPEATABLE READ",
        "0A000",
      );
    }
    const snapshot = capture(this.cluster.replication.importSnapshot(id, this.databaseName));
    const work = tx.db.state;
    work.freezeShared();
    work.schemas = snapshot.schemas;
    work.catalogExt = snapshot.catalogExt;
    work.collations = snapshot.collations;
    work.catalogExtensions = snapshot.catalogExtensions;
    work.defaultCollation = snapshot.defaultCollation;
    work.tableStats = snapshot.tableStats;
    tx.base = tx.refreshed = capture(snapshot);
    tx.firstSnapshot = true;
    return command("SET");
  }

  private findSavepoint(name: string): number {
    if (!this.transaction) throw pgError("internal", "SAVEPOINT can only be used in transaction blocks", "25P01");
    for (let i = this.transaction.savepoints.length - 1; i >= 0; i--)
      if (this.transaction.savepoints[i]?.name === name) return i;
    throw pgError("internal", `savepoint "${name}" does not exist`, "3B001");
  }

  /** Have the open transaction see what has been committed by now. */
  private refresh(tx: TransactionWorkspace): void {
    tx.base = refreshWorkspace(tx.base, tx.db.state, this.database.state, tx.refreshed);
    tx.refreshed = capture(tx.db.state);
  }

  private openWorkspace(text?: string): Database {
    const tx = this.transaction!;
    const isolation = tx.db.state.getSetting("transaction_isolation");
    const takesSnapshot = text !== undefined && !/^(?:set|reset|show|prepare|deallocate)\b/i.test(text);
    if (!tx.firstSnapshot || isolation === "read committed" || isolation === "read uncommitted") {
      this.refresh(tx);
      if (!tx.firstSnapshot) tx.revision = this.cluster.revision(this.databaseName);
    }
    if (takesSnapshot) tx.firstSnapshot = true;
    syncSequences(this.database.state, tx.db.state);
    return tx.db;
  }

  private takeLock(key: string, mode: LockMode, nowait = false): void {
    if (this.cluster.tryLock(this, key, true, mode)) return;
    if (nowait) throw pgError("internal", "could not obtain lock on relation", "55P03");
    throw new LockWait(key);
  }

  private relationKey(table: TableData): string {
    return `relation:${JSON.stringify([this.databaseName, table.oid])}`;
  }

  private lockRelations(db: Database, text: string): void {
    const explicit = /^lock\s+(?:table\s+)?(.+?)(?:\s+in\s+(.+?)\s+mode)?(?:\s+(nowait))?$/i.exec(text);
    if (explicit) {
      if (!this.inTransaction) throw pgError("internal", "LOCK TABLE can only be used in transaction blocks", "25P01");
      const modes: Record<string, RelationLockMode> = {
        "access share": "AccessShareLock",
        "row share": "RowShareLock",
        "row exclusive": "RowExclusiveLock",
        "share update exclusive": "ShareUpdateExclusiveLock",
        share: "ShareLock",
        "share row exclusive": "ShareRowExclusiveLock",
        exclusive: "ExclusiveLock",
        "access exclusive": "AccessExclusiveLock",
      };
      const mode = modes[(explicit[2] ?? "access exclusive").toLowerCase().replace(/\s+/g, " ")];
      if (!mode) throw pgError("syntax", "invalid lock mode", "42601");
      for (const name of explicit[1]!.split(",")) {
        const parts = name
          .trim()
          .replace(/^only\s+/i, "")
          .split(".")
          .map((part) => part.replace(/^"|"$/g, ""));
        const table = db.state.findTable(parts);
        if (!table) throw pgError("internal", `relation "${name.trim()}" does not exist`, "42P01");
        this.takeLock(this.relationKey(table), mode, !!explicit[3]);
      }
      return;
    }
    const statements = parseSql(text);
    const visit = (node: unknown, locksRows = false): void => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const child of node) visit(child, locksRows);
        return;
      }
      const value = node as {
        type?: string;
        name?: string[];
        table?: string[];
        tables?: string[][];
        concurrently?: boolean;
        lockingClause?: string | null;
      };
      if (value.type === "select" && value.lockingClause) locksRows = true;
      let names: string[][] = [],
        mode: RelationLockMode = "AccessShareLock";
      if (value.type === "from_table" && Array.isArray(value.name)) {
        names = [value.name];
        if (locksRows) mode = "RowShareLock";
      } else if (["insert", "update", "delete", "merge", "copy"].includes(value.type ?? "") && value.table) {
        names = [value.table];
        mode = "RowExclusiveLock";
      } else if (value.type === "create_index" && value.table) {
        names = [value.table];
        mode = value.concurrently ? "ShareUpdateExclusiveLock" : "ShareLock";
      } else if (value.type === "alter_table") {
        names = value.table ? [value.table] : value.name ? [value.name] : [];
        mode = "AccessExclusiveLock";
      } else if (value.type === "truncate") {
        names = value.tables ?? [];
        mode = "AccessExclusiveLock";
      }
      for (const name of names) {
        const table = db.state.findTable(name);
        if (table) {
          this.takeLock(this.relationKey(table), mode);
          if (value.type === "create_index") {
            const stmt = node as import("../ast/nodes.ts").CreateIndexStmt;
            const env = { ctx: new EngineCtx(db.state), params: null, ctes: new Map(), outer: null };
            if (stmt.concurrently && !this.pendingIndex) {
              const prepared = prepareCreateIndex(env, stmt);
              if (prepared) {
                prepared.schema.indexes.set(prepared.index.name, { ...prepared.index, valid: false });
                this.pendingIndex = { schema: prepared.schema.name, name: prepared.index.name };
              }
            }
            const index =
              this.pendingIndex && db.state.schemas.get(this.pendingIndex.schema)?.indexes.get(this.pendingIndex.name);
            const blockers = this.cluster.blockers(this.relationKey(table), this, "ShareLock");
            this.indexBuild = {
              pid: this.pid,
              datid: 5 + this.cluster.databaseNames().indexOf(this.databaseName),
              datname: this.databaseName,
              relid: table.oid,
              indexRelid: index?.oid ?? 0,
              command: stmt.concurrently ? "CREATE INDEX CONCURRENTLY" : "CREATE INDEX",
              phase: blockers.length ? "waiting for writers before build" : "building index",
              lockersTotal: blockers.length,
              currentLockerPid: blockers[0]?.pid,
            };
            if (stmt.concurrently && blockers[0])
              this.takeLock(`transaction:${this.databaseName}:${blockers[0].pid}`, "share");
          }
        }
      }
      for (const child of Object.values(node)) visit(child, locksRows);
    };
    for (const stmt of statements) visit(stmt);
    // DROP/REINDEX targets are catalog objects rather than FROM items.
    const ddl =
      /^(?:drop\s+table(?:\s+if\s+exists)?|truncate(?:\s+table)?|reindex\s+table(?:\s+concurrently)?)\s+([^\s;,]+)/i.exec(
        text,
      );
    if (ddl) {
      const table = db.state.findTable(ddl[1]!.replaceAll('"', "").split("."));
      if (table) this.takeLock(this.relationKey(table), "AccessExclusiveLock");
    }
  }

  private uniqueKeys(
    db: Database,
    table: TableData,
  ): Array<{ name: string; columns: string[]; nullsNotDistinct?: boolean }> {
    const keys = table.constraints.filter(
      (constraint): constraint is Extract<typeof constraint, { kind: "unique" | "primary_key" }> =>
        constraint.kind === "unique" || constraint.kind === "primary_key",
    );
    return [
      ...keys,
      ...(db.state.schemas.get(table.schema)?.indexesOn(table.name) ?? [])
        .filter(
          (index) =>
            index.unique &&
            !index.isConstraint &&
            index.valid !== false &&
            !index.where &&
            index.columns.every((column) => column.column !== null),
        )
        .map((index) => ({
          name: index.name,
          columns: index.columns.map((column) => column.column!),
          nullsNotDistinct: index.nullsNotDistinct,
        })),
    ];
  }

  private uniqueKey(table: TableData, name: string, values: readonly (string | null)[]): string {
    return `unique:${JSON.stringify([this.databaseName, table.oid, name, values])}`;
  }

  private lockInsertedPrimaryKey(db: Database, text: string, params: readonly BindValue[]): void {
    const stmt = parseSql(text)[0];
    if (stmt?.type !== "insert" || stmt.source === "default_values" || stmt.source.body.type !== "values") return;
    const table = db.state.findTable(stmt.table);
    if (!table) return;
    const columns = stmt.columns ?? table.columns.map((column) => column.name);
    for (const unique of this.uniqueKeys(db, table)) {
      const indexes = unique.columns.map((column) => columns.indexOf(column));
      if (indexes.some((index) => index < 0)) continue;
      for (const row of stmt.source.body.rows) {
        const values = indexes.map((index) => lockLiteral(row[index], params));
        if (values.some((value) => value === undefined) || (!unique.nullsNotDistinct && values.includes(null)))
          continue;
        this.takeLock(this.uniqueKey(table, unique.name, values as (string | null)[]), "exclusive");
      }
    }
  }

  private lockChanges(db: Database, before: DatabaseState, text: string): void {
    const ctx = new EngineCtx(db.state);
    const env: ExecEnv = { ctx, params: null, ctes: new Map(), outer: null };
    for (const change of tableChanges(before, db.state)) {
      const table = change.after ?? change.before!;
      const removed: Datum[][] = [];
      const added: Datum[][] = [];
      for (const row of rowChanges(change.before, change.after)) {
        if (row.before) removed.push(row.before);
        if (row.after) added.push(row.after);
      }
      const columns = table.columns.map((column) => column.name);
      const render = (row: Datum[]) =>
        row.map((value, index) => (value === null ? null : datumText(table.columns[index]!.type.id, value, ctx)));
      // A removed row keeps its keys when some added row carries the same unique/PK values.
      // Hash the signatures once: scanning `added` per removed row is quadratic in the table (#1288).
      const uniques = this.uniqueKeys(db, table);
      const positions = uniques.map((unique) => unique.columns.map((column) => columns.indexOf(column)));
      const signature = (rendered: (string | null)[]): string =>
        positions
          .map((indexes) =>
            indexes
              .map((at) => {
                if (at < 0) return "\u0000";
                const value = rendered[at];
                return value === undefined ? "\u0000" : value === null ? "\u0000N" : value;
              })
              .join("\u0001"),
          )
          .join("\u0002");
      const addedKeys = uniques.length === 0 ? null : new Set(added.map((candidate) => signature(render(candidate))));
      for (const row of removed) {
        const old = render(row);
        const sameKeys = addedKeys === null ? added.length > 0 : addedKeys.has(signature(old));
        this.takeLock(this.tableRowLockKey(table, columns, old), sameKeys ? "no_key_update" : "update");
      }
      const expressionSpecs = uniqueSpecsFor(env, table).filter(
        (spec) => spec.where || spec.keys.some((key) => key.expr),
      );
      for (const row of [...removed, ...added]) {
        for (const spec of expressionSpecs) {
          const key = uniqueKeyOf(env, table, spec, row);
          if (key !== null) this.takeLock(this.uniqueKey(table, spec.name, [key]), "exclusive");
        }
        const values = render(row);
        for (const unique of uniques) {
          const key = unique.columns.map(
            (column) => values[table.columns.findIndex((item) => item.name === column)] ?? null,
          );
          if (unique.nullsNotDistinct || !key.includes(null))
            this.takeLock(this.uniqueKey(table, unique.name, key), "exclusive");
        }
      }
      // Rows committed since this transaction's snapshot, keyed by unique spec. Built once so a
      // bulk UPDATE does not rescan the table per written row (#1288).
      const tx = this.transaction;
      const conflictSpecs =
        tx && ["repeatable read", "serializable"].includes(db.state.getSetting("transaction_isolation") ?? "")
          ? uniqueSpecsFor(env, table)
          : null;
      const conflictKeys = new Map<string, Set<string>>();
      if (tx && conflictSpecs && added.length > 0) {
        for (const { after: candidate } of this.committedSince(tx, table)) {
          if (!candidate) continue;
          for (const spec of conflictSpecs) {
            const key = uniqueKeyOf(env, table, spec, candidate);
            if (key === null) continue;
            const keys = conflictKeys.get(spec.name) ?? new Set<string>();
            keys.add(key);
            conflictKeys.set(spec.name, keys);
          }
        }
      }
      for (const row of added) {
        if (conflictSpecs) {
          for (const spec of conflictSpecs) {
            const key = uniqueKeyOf(env, table, spec, row);
            if (key === null || !conflictKeys.get(spec.name)?.has(key)) continue;
            if (/\bon\s+conflict\b/i.test(text)) throw serializationFailure();
            throw pgError("internal", `duplicate key value violates unique constraint "${spec.name}"`, "23505");
          }
        }
        for (const fk of table.constraints) {
          if (fk.kind !== "foreign_key" || !db.state.findTable([fk.refSchema, fk.refTable])) continue;
          const parent = referencedRow(env, table, fk, row);
          if (parent)
            this.takeLock(
              this.tableRowLockKey(
                parent.table,
                parent.table.columns.map((column) => column.name),
                parent.row.map((value, index) =>
                  value === null ? null : datumText(parent.table.columns[index]!.type.id, value, ctx),
                ),
              ),
              "key_share",
            );
        }
      }
    }
  }

  /** What others have committed to a table since the snapshot of the open transaction. */
  private committedSince(tx: TransactionWorkspace, { schema, name }: TableData): RowChange[] {
    return rowChanges(
      tx.base.schemas.get(schema)?.tables.get(name),
      this.database.state.schemas.get(schema)?.tables.get(name),
    );
  }

  private runQuery(db: Database, text: string, params: BindValue[]): TextResultSet {
    if (this.pendingIndex) {
      const stmt = parseSql(text)[0];
      if (stmt?.type === "create_index" && stmt.concurrently) {
        const schema = db.state.getSchema(this.pendingIndex.schema);
        const index = schema.indexes.get(this.pendingIndex.name)!;
        const table = schema.tables.get(index.table)!;
        finishCreateIndex({ ctx: new EngineCtx(db.state), params: null, ctes: new Map(), outer: null }, stmt, {
          schema,
          index,
          table,
        });
        return { columns: [], columnTypes: [], rows: [], rowCount: 0, command: "CREATE INDEX" };
      }
    }
    if (/^lock\s/i.test(text)) return { columns: [], columnTypes: [], rows: [], rowCount: 0, command: "LOCK TABLE" };
    const stmt = /\bfor\b/i.test(text) ? parseSql(text)[0] : undefined;
    if (stmt?.type === "select" && stmt.rowLocks) return this.lockRows(db, text, stmt, stmt.rowLocks, params);
    this.lockMutatedRows(db, text, params);
    this.lockInsertedPrimaryKey(db, text, params);
    return db.prepare(text).textResult(...params);
  }

  /** Lock the rows an UPDATE or DELETE is about to write. */
  private lockMutatedRows(db: Database, text: string, params: BindValue[]): void {
    const lockQuery = lockedMutationQuery(text);
    if (!lockQuery) return;
    const stmt = parseSql(text)[0];
    const table = stmt && (stmt.type === "update" || stmt.type === "delete") ? db.state.findTable(stmt.table) : null;
    const changesKey =
      stmt?.type === "update" &&
      table &&
      this.uniqueKeys(db, table).some((unique) =>
        unique.columns.some((column) => stmt.sets.some((set) => set.columns.some((target) => target.name === column))),
      );
    const probe = parseSql(lockQuery)[0] as SelectStmt;
    if (probe.body.type !== "select_core") return;
    // the target comes first, before the FROM / USING items
    const target = probe.body.from[0];
    if (target?.type !== "from_table") return;
    // a table's rows are told apart by the columns the plan adds, a view's by all it returns
    const body = table ? { ...probe.body, targets: [] } : probe.body;
    const clause: RowLockClause = {
      strength: stmt?.type === "delete" || changesKey ? "update" : "no key update",
      of: [target.alias ?? target.name[target.name.length - 1]!],
      wait: "wait",
    };
    withoutUsageTracking(db.state, () => this.lockRows(db, lockQuery, { ...probe, body }, [clause], params));
  }

  /** Run a SELECT and lock the rows its result is made of, in the order it returns them. */
  private lockRows(
    db: Database,
    text: string,
    stmt: SelectStmt,
    clauses: readonly RowLockClause[],
    params: BindValue[],
  ): TextResultSet {
    // rows are counted once they are locked: the ones SKIP LOCKED passes over do not use up the LIMIT
    const limit = stmt.limitWithTies ? undefined : rowCountOf(stmt.limit, params, Number.POSITIVE_INFINITY);
    const offset = rowCountOf(stmt.offset, params, 0);
    const counted = limit !== undefined && offset !== undefined;
    const plan = planRowLocks(db.state, counted ? { ...stmt, limit: null, offset: null } : stmt, clauses);
    const result = Statement.create(db, text, [plan.query]).textResult(...params);
    const width = result.columns.length - plan.keys;
    const first = counted ? offset : 0;
    const end = counted ? (limit === 0 ? 0 : offset + limit) : Number.POSITIVE_INFINITY;
    const overtaken = new Map<TableData, Set<string>>();
    const rows: (string | null)[][] = [];
    let locked = 0;
    for (const full of result.rows) {
      if (locked >= end) break;
      const row = full.slice(0, width);
      if (!plan.targets.every((target) => this.lockRow(target, row, full.slice(width), overtaken))) continue;
      // the rows OFFSET leaves out are locked all the same
      if (locked++ >= first) rows.push(row);
    }
    return {
      ...result,
      columns: result.columns.slice(0, width),
      columnTypes: result.columnTypes.slice(0, width),
      ...(result.columnMods ? { columnMods: result.columnMods.slice(0, width) } : {}),
      rows,
      rowCount: rows.length,
    };
  }

  /** Lock the row of one table that a result row is made of. False when it is locked and SKIP LOCKED passes over it. */
  private lockRow(
    { table, name, columns, keyed, at, mode, wait }: RowLockTarget,
    row: (string | null)[],
    keys: (string | null)[],
    overtaken: Map<TableData, Set<string>>,
  ): boolean {
    const identity = keys.slice(at, at + columns.length);
    // a primary key is never NULL: this is the side an outer join found no row for
    if (keyed && identity.includes(null)) return true;
    const key = table
      ? this.tableRowLockKey(table, columns, identity)
      : `row:${this.databaseName}:${name}:${JSON.stringify(row)}`;
    if (!this.cluster.tryLock(this, key, true, mode)) {
      if (wait === "skip locked") return false;
      if (wait === "nowait") {
        const relation = table?.name ?? name;
        throw pgError("internal", `could not obtain lock on row in relation "${relation}"`, "55P03");
      }
      throw new LockWait(key);
    }
    const tx = this.transaction;
    if (
      table &&
      tx?.firstSnapshot &&
      ["repeatable read", "serializable"].includes(tx.db.state.getSetting("transaction_isolation") ?? "")
    ) {
      let since = overtaken.get(table);
      if (!since) overtaken.set(table, (since = this.overtakenRows(tx, table)));
      if (since.has(key)) throw serializationFailure();
    }
    return true;
  }

  /** The rows of the transaction's snapshot that somebody else has changed or removed since. */
  private overtakenRows(tx: TransactionWorkspace, table: TableData): Set<string> {
    const keys = new Set<string>();
    const baseline = tx.base.schemas.get(table.schema)?.tables.get(table.name);
    if (!baseline) return keys;
    const names = baseline.columns.map((column) => column.name);
    for (const { before } of this.committedSince(tx, table)) {
      const values = before?.map((value, at) =>
        value === null ? null : datumText(baseline.columns[at]!.type.id, value, UTC_OUTPUT),
      );
      if (values) keys.add(this.tableRowLockKey(baseline, names, values));
    }
    return keys;
  }

  private tableRowLockKey(table: TableData, columns: readonly string[], row: (string | null)[]): string {
    const primary = table.constraints.find((constraint) => constraint.kind === "primary_key");
    const indexes = primary?.columns.map((column) => columns.indexOf(column)) ?? [];
    const identity = indexes.length > 0 && indexes.every((index) => index >= 0) ? indexes.map((i) => row[i]) : row;
    return `row:${this.databaseName}:${table.oid}:${JSON.stringify(identity)}`;
  }

  private flushNotifies(): void {
    const seen = new Set<string>();
    for (const { channel, payload } of this.pendingNotifies.splice(0)) {
      const key = JSON.stringify([channel, payload]);
      if (!seen.has(key)) this.cluster.notify(this, channel, payload);
      seen.add(key);
    }
  }

  private executeClusterDdl(text: string): Outcome {
    if (this.inTransaction) {
      throw pgError("internal", "CREATE/DROP/ALTER DATABASE cannot run inside a transaction block", "25001");
    }
    const create = /^create\s+database\s+("(?:[^" ]|"")+"|[A-Za-z_][\w$]*)(.*)$/i.exec(text);
    if (create) {
      const name = create[1]!.startsWith('"')
        ? create[1]!.slice(1, -1).replaceAll('""', '"')
        : create[1]!.toLowerCase();
      let options = create[2]!
        .trim()
        .replace(/^with\b/i, "")
        .trim();
      let template: string | undefined, locale: string | undefined;
      while (options) {
        const option =
          /^(template|locale|lc_collate|lc_ctype)\s*(?:=\s*)?('(?:[^']|'')*'|"(?:[^"]|"")*"|[^\s]+)\s*/i.exec(options);
        if (!option) throw pgError("syntax", "unsupported CREATE DATABASE option", "0A000");
        const value = option[2]!
          .replace(/^['"]|['"]$/g, "")
          .replaceAll("''", "'")
          .replaceAll('""', '"');
        if (option[1]!.toLowerCase() === "template") template = value;
        else if (option[1]!.toLowerCase() !== "lc_ctype") locale = value;
        options = options.slice(option[0].length);
      }
      if (locale) resolveCollation(this.database.state, locale);
      this.cluster.createDatabase(name, template, locale);
      return command("CREATE DATABASE");
    }
    const drop = DROP_DATABASE.exec(text);
    if (drop) {
      const name = identifier(drop[2], drop[3]);
      if (drop[1] && !this.cluster.getDatabase(name)) return command("DROP DATABASE");
      this.cluster.dropDatabase(name, this);
      return command("DROP DATABASE");
    }
    const rename = RENAME_DATABASE.exec(text);
    if (rename) {
      const from = identifier(rename[1], rename[2]);
      const to = identifier(rename[3], rename[4]);
      this.cluster.renameDatabase(from, to, this);
      return command("ALTER DATABASE");
    }
    throw pgError("syntax", "unsupported CREATE/DROP/ALTER DATABASE option", "0A000");
  }

  private listen(channel: string): Outcome {
    if (this.inTransaction) {
      this.pendingListens.delete(channel);
      this.pendingListens.set(channel, true);
      return command("LISTEN");
    }
    const set = this.cluster.listeners.get(channel) ?? new Set<Session>();
    set.add(this);
    this.cluster.listeners.set(channel, set);
    return command("LISTEN");
  }

  private unlisten(channel: string): Outcome {
    if (this.inTransaction) {
      this.pendingListens.delete(channel);
      this.pendingListens.set(channel, false);
      return command("UNLISTEN");
    }
    if (channel === "*") for (const set of this.cluster.listeners.values()) set.delete(this);
    else this.cluster.listeners.get(channel)?.delete(this);
    return command("UNLISTEN");
  }

  private applyListens(): void {
    for (const [channel, listen] of this.pendingListens) {
      if (channel === "*") {
        for (const set of this.cluster.listeners.values()) set.delete(this);
      } else if (listen) {
        const set = this.cluster.listeners.get(channel) ?? new Set<Session>();
        set.add(this);
        this.cluster.listeners.set(channel, set);
      } else this.cluster.listeners.get(channel)?.delete(this);
    }
  }

  // --- simple query -------------------------------------------------------------------------

  private async query(script: string): Promise<void> {
    this.busy = true;
    if (this.replicationMode) {
      // a snapshot CREATE_REPLICATION_SLOT exported lasts until the next command of its connection
      this.cluster.replication.releaseSnapshots(this.pid);
      let replication: ReplicationCommand | null;
      try {
        replication = parseReplicationCommand(script);
      } catch (error) {
        this.write(backend.errorResponse(errorFields(error)));
        if (this.inTransaction) this.aborted = true;
        this.readyForQuery();
        return;
      }
      if (replication) {
        await this.replicationCommand(replication);
        return;
      }
    }
    const statements = splitStatements(script);
    if (statements.length === 0) {
      this.write(backend.emptyQueryResponse());
      this.readyForQuery();
      return;
    }
    if (statements.length === 1) {
      const copy = this.copyStatement(statements[0] as string);
      if (copy?.direction === "from") {
        await this.beginCopyIn(copy, statements[0] as string);
        return;
      }
      if (copy?.direction === "to") {
        try {
          const outcome = await this.execute(statements[0] as string);
          this.sendCopyOut(outcome, this.copyColumnCount(copy));
        } catch (error) {
          this.write(backend.errorResponse(errorFields(error)));
          if (this.inTransaction) this.aborted = true;
        }
        this.readyForQuery();
        return;
      }
    }
    // Several statements in one message run as one implicit transaction block, unless the
    // script manages transactions itself or one is already open.
    const implicit = statements.length > 1 && !this.inTransaction && !statements.some((s) => TX_CONTROL.test(s));
    let failed = false;
    try {
      if (implicit) await this.execute("BEGIN");
      for (const statement of statements) {
        const outcome = await this.execute(statement);
        this.sendOutcome(outcome, [], { rowDescription: true });
        await this.acknowledged();
      }
      if (implicit) await this.execute("COMMIT", [], "simple", true);
    } catch (error) {
      if (error instanceof ConnectionDropped) return;
      failed = true;
      this.write(backend.errorResponse(errorFields(error)));
      if (implicit && this.inTransaction) {
        await this.execute("ROLLBACK").catch(() => undefined);
      }
    }
    if (failed && this.inTransaction) this.aborted = true;
    this.readyForQuery();
    await this.acknowledged();
  }

  // --- logical replication (walsender) commands ------------------------------------------------

  /**
   * A replication command of a `replication=database` connection
   * (https://www.postgresql.org/docs/18/protocol-replication.html).
   */
  private async replicationCommand(command: ReplicationCommand): Promise<void> {
    const replication = this.cluster.replication;
    try {
      if (this.aborted) {
        throw pgError(
          "internal",
          "current transaction is aborted, commands ignored until end of transaction block",
          "25P02",
        );
      }
      switch (command.kind) {
        case "identify_system": {
          const lsn = formatLsn(replication.currentLsn(this.databaseName));
          const rows = commandRows(
            "IDENTIFY_SYSTEM",
            [["systemid"], ["timeline", 23], ["xlogpos"], ["dbname"]],
            [SYSTEM_IDENTIFIER, "1", lsn, this.databaseName],
          );
          for (const bytes of rows) this.write(bytes);
          break;
        }
        case "create_replication_slot": {
          if (command.physical) {
            throw new PostgresError(
              "feature_not_supported",
              "physical replication slots are not supported by this server",
              "0A000",
            );
          }
          if (command.snapshot === "use") {
            if (!this.transaction) {
              throw pgError(
                "internal",
                "CREATE_REPLICATION_SLOT ... (SNAPSHOT 'use') must be called inside a transaction",
                "XX000",
              );
            }
            if (this.transaction.firstSnapshot) {
              throw pgError(
                "internal",
                "CREATE_REPLICATION_SLOT ... (SNAPSHOT 'use') must be called before any query",
                "XX000",
              );
            }
          } else if (this.transaction) {
            const option = command.snapshot === "export" ? "export" : "nothing";
            throw pgError(
              "internal",
              `CREATE_REPLICATION_SLOT ... (SNAPSHOT '${option}') must not be called inside a transaction`,
              "XX000",
            );
          }
          await this.waitForConsistentPoint();
          await this.cluster.acquireTurn(this);
          let row: Array<string | null>;
          try {
            const slot = replication.createSlot(
              this.databaseName,
              command.slot,
              command.plugin,
              command.temporary ? this.pid : null,
            );
            let snapshotName: string | null = null;
            if (command.snapshot === "export") {
              snapshotName = replication.exportSnapshot(this.databaseName, capture(this.database.state), this.pid);
            } else if (command.snapshot === "use") {
              const tx = this.transaction!;
              this.refresh(tx);
              tx.firstSnapshot = true;
            }
            row = [slot.name, formatLsn(slot.consistentLsn), snapshotName, slot.plugin];
          } finally {
            this.cluster.releaseTurn(this);
          }
          const rows = commandRows(
            "CREATE_REPLICATION_SLOT",
            [["slot_name"], ["consistent_point"], ["snapshot_name"], ["output_plugin"]],
            row,
          );
          for (const bytes of rows) this.write(bytes);
          break;
        }
        case "drop_replication_slot":
          replication.dropSlot(command.slot, this.pid, command.wait);
          this.write(backend.commandComplete("DROP_REPLICATION_SLOT"));
          break;
        case "start_replication": {
          if (this.transaction) {
            throw pgError("internal", "cannot execute START_REPLICATION inside a transaction block", "25001");
          }
          const sender = replication.startStream(this.databaseName, this.pid, command, {
            write: (bytes) => this.write(bytes),
            fail: (failure) => this.walsenderFailed(failure),
          });
          if (sender.active) {
            // streaming: no ReadyForQuery until the client ends the copy
            this.walsender = sender;
            return;
          }
          break;
        }
        case "unsupported":
          throw new PostgresError(
            "feature_not_supported",
            `${command.command} is not supported by this server: it has logical replication only`,
            "0A000",
          );
      }
    } catch (error) {
      this.write(backend.errorResponse(errorFields(error)));
      if (this.inTransaction) this.aborted = true;
    }
    this.readyForQuery();
  }

  /**
   * CREATE_REPLICATION_SLOT waits, as PostgreSQL waits for running transactions, until no other
   * session of the database has an open transaction that wrote: their changes are not captured.
   */
  private async waitForConsistentPoint(): Promise<void> {
    for (;;) {
      if (this.cancelled) throw pgError("internal", "canceling statement due to user request", "57014");
      const writing = [...this.cluster.sessions.values()].some(
        (session) =>
          session !== this &&
          session.databaseName === this.databaseName &&
          (session as Partial<Connection>).hasOpenWrites?.() === true,
      );
      if (!writing) return;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** CopyData, CopyDone, CopyFail or Terminate from the client of a streaming walsender. */
  private handleWalsender(sender: WalSender, type: string, body: ByteReader): void {
    switch (type) {
      case "d":
        sender.receive(body.rest());
        return;
      case "c":
        sender.stop();
        this.walsender = null;
        this.write(backend.copyDone());
        this.write(backend.commandComplete("START_REPLICATION"));
        this.readyForQuery();
        return;
      case "f":
        sender.stop();
        this.walsender = null;
        this.write(backend.errorResponse({ code: "57014", message: `COPY from stdin failed: ${body.cstring()}` }));
        this.readyForQuery();
        return;
      case "X":
        this.socket.end();
        this.dispose();
        return;
      default:
        this.fatal("08P01", `unexpected message type ${JSON.stringify(type)} during COPY`);
    }
  }

  /** The stream ended from the server side: a replication timeout ends the connection. */
  private walsenderFailed(failure: PostgresError): void {
    const streaming = this.walsender !== null;
    this.walsender = null;
    if (failure.sqlState === "08006") {
      this.write(backend.errorResponse({ ...errorFields(failure), severity: "FATAL" }));
      this.socket.end();
      this.dispose();
      return;
    }
    this.write(backend.errorResponse(errorFields(failure)));
    if (streaming) this.readyForQuery();
  }

  private copyStatement(sql: string): CopyStmt | null {
    try {
      const statements = parseSql(sql);
      const stmt = statements.length === 1 ? statements[0] : undefined;
      return stmt?.type === "copy" ? stmt : null;
    } catch {
      return null;
    }
  }

  private copyColumnCount(stmt: CopyStmt): number {
    if (stmt.columns) return stmt.columns.length;
    const table = stmt.table;
    if (table) return this.inSession(this.database, () => this.database.state.findTable(table)?.columns.length ?? 0);
    return 0;
  }

  private async handleCopyIn(type: string, body: ByteReader): Promise<void> {
    const copy = this.copyIn as CopyIn;
    if (type === "d") {
      try {
        copy.buffer += copy.decoder.decode(body.rest(), { stream: true });
        this.flushCopyRecords(copy, false);
      } catch (error) {
        this.abortCopyIn(copy, error, true);
      }
      return;
    }
    if (type === "f") {
      const detail = body.cstring();
      this.abortCopyIn(copy, pgError("internal", `COPY from stdin failed: ${detail}`, "57014"), false);
      return;
    }
    if (type === "c") {
      await this.finishCopyIn(copy);
      return;
    }
    if (type === "H") return;
    if (type === "X") {
      this.socket.end();
      this.dispose();
      return;
    }
    this.fatal("08P01", `unexpected frontend message type ${JSON.stringify(type)} during COPY`);
  }

  /** Engine work of a COPY in progress. A workspace already carries the session's settings. */
  private inCopy<T>(copy: Pick<CopyIn, "database" | "workspace">, fn: () => T): T {
    return copy.workspace ? fn() : this.inSession(copy.database, fn);
  }

  private async beginCopyIn(stmt: CopyStmt, sql: string): Promise<void> {
    await this.cluster.acquireTurn(this);
    const workspace = this.transaction ? this.openWorkspace() : null;
    const database = workspace ?? this.database;
    const undo = workspace === null && this.cluster.durability ? this.checkpoint(database) : null;
    this.inCopy({ database, workspace: workspace !== null }, () =>
      workspace ? database.transactions.savepoint("__wire_copy", true) : database.transactions.begin(),
    );
    takeTruncate(database.state);
    this.copyIn = {
      stmt,
      sql,
      database,
      workspace: workspace !== null,
      undo,
      buffer: "",
      decoder: new TextDecoder(),
      rowCount: 0,
      headerPending: stmt.options.header === true || String(stmt.options.header ?? "").toLowerCase() === "true",
      loggedData: "",
      replicaBefore: this.cluster.replication.capturing(this.databaseName) ? capture(database.state) : null,
      replicaMark: this.replicationBuffer.mark(),
    };
    this.write(backend.copyInResponse(this.copyColumnCount(stmt)));
  }

  private async finishCopyIn(copy: CopyIn): Promise<void> {
    const tx = copy.database.transactions;
    try {
      copy.buffer += copy.decoder.decode();
      this.flushCopyRecords(copy, true);
      const replicate = () => {
        if (!copy.replicaBefore) return;
        const { replicaBefore } = copy;
        copy.replicaBefore = null;
        captureInto(
          this.cluster.replication,
          this.databaseName,
          this.replicationBuffer,
          replicaBefore,
          copy.database.state,
        );
      };
      if (copy.workspace) {
        tx.releaseSavepoint("__wire_copy");
        replicate();
        this.transaction!.writes = true;
      } else {
        replicate();
        tx.commit();
        this.cluster.changed(this.databaseName);
      }
      const commit = copy.undo ? await this.persist(copy.sql, [copy.database], copy.undo) : null;
      if (!copy.workspace) this.publishReplication();
      this.copyIn = null;
      this.cluster.releaseTurn(this);
      if (commit) await this.cluster.durability?.beforeAcknowledge(commit);
      this.write(backend.commandComplete(`COPY ${copy.rowCount}`));
      await this.acknowledged();
      this.readyForQuery();
    } catch (error) {
      this.abortCopyIn(copy, error, false);
    }
  }

  private flushCopyRecords(copy: CopyIn, final: boolean): void {
    const format = String(copy.stmt.options.format ?? "text").toLowerCase();
    const quote = String(copy.stmt.options.quote ?? '"');
    const boundaries: number[] = [];
    let quoted = false;
    for (let i = 0; i < copy.buffer.length; i++) {
      const char = copy.buffer[i];
      if (format === "csv" && char === quote) {
        if (quoted && copy.buffer[i + 1] === quote) i++;
        else quoted = !quoted;
      } else if (char === "\n" && !quoted) {
        boundaries.push(i + 1);
      }
    }
    if (final && quoted) {
      throw new PostgresError("invalid_text_representation", "unterminated CSV quoted field", "22P04");
    }
    const end = boundaries.at(-1) ?? 0;
    const data = final ? copy.buffer : end > 0 ? copy.buffer.slice(0, end) : "";
    if (data === "") return;
    copy.buffer = final ? "" : copy.buffer.slice(end);
    const stmt = copy.headerPending ? copy.stmt : { ...copy.stmt, options: { ...copy.stmt.options, header: false } };
    const env = {
      ctx: new EngineCtx(copy.database.state),
      params: null,
      ctes: new Map(),
      outer: null,
    };
    const result = this.inCopy(copy, () => this.cluster.as(this, () => executeCopyFromData(env, stmt, data)));
    copy.rowCount += result.rowCount;
    copy.loggedData += data;
    copy.headerPending = false;
  }

  private abortCopyIn(copy: CopyIn, error: unknown, drain: boolean): void {
    const tx = copy.database.transactions;
    if (tx.inTransaction)
      this.inCopy(copy, () => (copy.workspace ? tx.rollbackToSavepoint("__wire_copy") : tx.rollback()));
    this.replicationBuffer.restore(copy.replicaMark);
    if (!copy.workspace) this.replicationBuffer.clear();
    if (this.inTransaction) this.aborted = true;
    this.cluster.releaseTurn(this);
    this.copyIn = null;
    this.copyDrain = drain;
    this.write(backend.errorResponse(errorFields(error)));
    if (!drain) this.readyForQuery();
  }

  private sendCopyOut(outcome: Outcome, columns: number): void {
    if (outcome.empty) throw pgError("internal", "COPY TO produced no result", "XX000");
    this.write(backend.copyOutResponse(columns));
    for (const row of outcome.result.rows) {
      const line = row[0] ?? "";
      this.write(backend.copyData(utf8.encode(`${line}\n`)));
    }
    this.write(backend.copyDone());
    this.write(backend.commandComplete(outcome.tag));
  }

  private sendOutcome(
    outcome: Outcome,
    resultFormats: number[],
    opts: { rowDescription: boolean; from?: number; limit?: number; strictBinary?: boolean } = {
      rowDescription: false,
    },
  ): "done" | "suspended" {
    const from = opts.from ?? 0;
    const limit = opts.limit ?? 0;
    if (outcome.empty) {
      this.write(backend.emptyQueryResponse());
      return "done";
    }
    const { result } = outcome;
    if (from === 0 && result.columns.length > 0 && opts.rowDescription) {
      this.write(backend.rowDescription(this.fields(result, resultFormats)));
    }
    const formats = this.columnFormats(result, resultFormats, opts.strictBinary === true);
    const end = limit > 0 ? Math.min(result.rows.length, from + limit) : result.rows.length;
    for (let i = from; i < end; i++) {
      const row = result.rows[i] as (string | null)[];
      this.write(
        backend.dataRow(
          row.map((value, c) => {
            if (value === null) return null;
            const type = result.columnTypes[c] as string;
            return formats[c] === 1 ? (binaryResult(type, value) ?? utf8.encode(value)) : utf8.encode(value);
          }),
        ),
      );
    }
    if (limit > 0 && end < result.rows.length) {
      this.write(backend.portalSuspended());
      return "suspended";
    }
    this.write(backend.commandComplete(outcome.tag));
    return "done";
  }

  /**
   * The format each column is sent in. A type without a binary encoding is sent as text, which
   * is only honest when the client read that in a `RowDescription`: with no Describe of the
   * portal the client decodes whatever it asked for, so `strict` refuses with `0A000`.
   */
  private columnFormats(result: TextResultSet, requested: number[], strict = false): (0 | 1)[] {
    return result.columnTypes.map((type, i) => {
      const want = requested.length === 0 ? 0 : requested.length === 1 ? requested[0] : requested[i];
      if (want !== 1) return 0;
      if (binaryEncodable(type)) return 1;
      if (strict) throw pgError("internal", `binary result format is not supported for type ${type}`, "0A000");
      return 0;
    });
  }

  private fields(result: TextResultSet, requested: number[]): FieldDescription[] {
    const formats = this.columnFormats(result, requested);
    return result.columns.map((name, i) => {
      const type = result.columnTypes[i] as string;
      return {
        name,
        typeOid: typeOid(type),
        typeLen: TYPLEN[type] ?? -1,
        typeMod: wireTypeModifier(type, result.columnMods?.[i]),
        format: formats[i] as 0 | 1,
      };
    });
  }

  // --- extended query -----------------------------------------------------------------------

  private async parse(body: ByteReader): Promise<void> {
    const name = body.cstring();
    const sql = body.cstring();
    const count = body.i16();
    const paramOids: number[] = [];
    for (let i = 0; i < count; i++) paramOids.push(body.i32());
    const text = sql.trim();
    const wire = normalizeWireSql(text);
    const started = performance.now();
    try {
      if (wire !== "" && !LISTEN.test(wire) && !UNLISTEN.test(wire) && !NOTIFY.test(wire) && !TX_CONTROL.test(wire)) {
        // Syntax is checked now (a parse error belongs to Parse), the statement runs at Execute.
        if (!isClusterDdl(wire)) this.database.prepare(text);
      }
      if (name !== "" && this.prepared.has(name)) {
        throw pgError("internal", `prepared statement "${name}" already exists`, "42P05");
      }
    } catch (error) {
      this.log("parse", text, [], started, error);
      throw error;
    }
    this.prepared.set(name, { name, sql: text, paramOids });
    this.write(backend.parseComplete());
  }

  private bind(body: ByteReader): void {
    const seen: { sql: string; params: BindValue[] } = { sql: "", params: [] };
    const started = performance.now();
    try {
      this.bindPortal(body, seen);
    } catch (error) {
      this.log("bind", seen.sql, seen.params, started, error);
      throw error;
    }
  }

  /** Bind; `seen` collects the statement and values decoded so far, for the log of a failed Bind. */
  private bindPortal(body: ByteReader, seen: { sql: string; params: BindValue[] }): void {
    const portalName = body.cstring();
    const statementName = body.cstring();
    const prepared = this.prepared.get(statementName);
    if (!prepared) throw pgError("internal", `prepared statement "${statementName}" does not exist`, "26000");
    seen.sql = prepared.sql;
    const formatCount = body.i16();
    const paramFormats: number[] = [];
    for (let i = 0; i < formatCount; i++) paramFormats.push(body.i16());
    const paramCount = body.i16();
    const params: BindValue[] = [];
    seen.params = params;
    // A binary value is read by its type: the declared one, else the one Describe or inference gave.
    const oidOf = (i: number): number => prepared.paramOids[i] || this.resolveParamOids(prepared)[i] || 0;
    for (let i = 0; i < paramCount; i++) {
      const length = body.i32();
      const bytes = length === -1 ? null : body.take(length);
      const format = paramFormats.length === 0 ? 0 : paramFormats.length === 1 ? paramFormats[0] : paramFormats[i];
      if (bytes === null) params.push(null);
      else if (format === 1) params.push(decodeBinaryParam(oidOf(i), bytes));
      else params.push(utf8.decode(bytes));
    }
    const resultCount = body.i16();
    const resultFormats: number[] = [];
    for (let i = 0; i < resultCount; i++) resultFormats.push(body.i16());
    if (portalName !== "" && this.portals.has(portalName)) {
      throw pgError("internal", `portal "${portalName}" already exists`, "42P03");
    }
    this.portals.set(portalName, { name: portalName, prepared, params, resultFormats, cursor: 0 });
    this.write(backend.bindComplete());
  }

  private async describe(body: ByteReader): Promise<void> {
    const kind = String.fromCharCode(body.u8());
    const name = body.cstring();
    if (kind === "S") {
      const prepared = this.prepared.get(name);
      if (!prepared) throw pgError("internal", `prepared statement "${name}" does not exist`, "26000");
      const oids = this.resolveParamOids(prepared, true);
      this.write(backend.parameterDescription(oids));
      const shape = await this.shapeOf(prepared, oids.length);
      this.write(shape ? backend.rowDescription(this.fields(shape, [])) : backend.noData());
      return;
    }
    const portal = this.portals.get(name);
    if (!portal) throw pgError("internal", `portal "${name}" does not exist`, "34000");
    this.busy = true;
    portal.outcome ??= await this.execute(portal.prepared.sql, portal.params, "describe");
    portal.described = true;
    const outcome = portal.outcome;
    if (outcome.empty || outcome.result.columns.length === 0) this.write(backend.noData());
    else this.write(backend.rowDescription(this.fields(outcome.result, portal.resultFormats)));
  }

  /**
   * The parameter types of a prepared statement: what `Parse` declared, and for each `$n` it
   * left at zero the type PostgreSQL infers from the SQL (`text` when nothing does). The
   * catalog is the one this session sees, so a table created earlier in its open transaction
   * is known. Cached on the statement; `fresh` re-reads it (Describe), as DDL may have run.
   */
  private resolveParamOids(prepared: Prepared, fresh = false): number[] {
    if (prepared.resolvedOids && !fresh) return prepared.resolvedOids;
    let oids: number[];
    try {
      oids = this.withCatalog((db) => inferParamOids(db, prepared.sql, prepared.paramOids));
    } catch {
      oids = prepared.paramOids.map((oid) => oid || 25);
    }
    prepared.resolvedOids = oids;
    return oids;
  }

  /** Run `fn` on the catalog this session sees: its open transaction's workspace, else the database. */
  private withCatalog<T>(fn: (db: Database) => T): T {
    if (this.transaction === null) return this.inSession(this.database, () => fn(this.database));
    return fn(this.openWorkspace());
  }

  /**
   * The row shape of a statement that returns rows, for Describe on a statement.
   * `INSERT`/`UPDATE`/`DELETE ... RETURNING` is described from the catalog: a trial run binds
   * nulls and fails NOT NULL, and Describe would answer NoData. Bun then reads one DataRow cell
   * and treats the rest of the message as a broken protocol frame.
   * Other row-returning statements are a trial run with a null for each `$n`, rolled back. A
   * trial that fails is described as returning no data. Inside a transaction block the trial
   * runs on the session's workspace, which holds the tables the block has created.
   */
  private async shapeOf(prepared: Prepared, paramCount: number): Promise<TextResultSet | null> {
    const params = Array.from({ length: paramCount }, () => null);
    if (this.transaction !== null) {
      const source = this.openWorkspace();
      const workspace = new Database({ now: source.now, seed: source.seed });
      workspace.state.restoreFrom(capture(source.state));
      workspace.state.systemFunctions = source.state.systemFunctions;
      workspace.state.hypotheticalIndexes = new Map(source.state.hypotheticalIndexes);
      try {
        return (
          returningShape(workspace, prepared.sql) ??
          (RETURNS_ROWS.test(prepared.sql)
            ? withoutUsageTracking(workspace.state, () => workspace.prepare(prepared.sql).textResult(...params))
            : null)
        );
      } catch {
        return null;
      } finally {
        workspace.close();
      }
    }
    const described = this.inSession(this.database, () => returningShape(this.database, prepared.sql));
    if (described) return described;
    if (!RETURNS_ROWS.test(prepared.sql)) return null;
    const db = this.database.branch();
    db.state.settings = new Map(this.settings);
    db.state.settingDefaults = this.settingDefaults;
    db.state.hypotheticalIndexes = new Map(this.hypotheticalIndexes);
    try {
      return withoutUsageTracking(db.state, () => db.prepare(prepared.sql).textResult(...params));
    } catch {
      return null;
    } finally {
      db.close();
    }
  }

  private async executePortal(body: ByteReader): Promise<void> {
    const name = body.cstring();
    const maxRows = body.i32();
    const portal = this.portals.get(name);
    if (!portal) throw pgError("internal", `portal "${name}" does not exist`, "34000");
    this.busy = true;
    try {
      portal.outcome ??= await this.execute(portal.prepared.sql, portal.params, "execute");
    } catch (error) {
      if (error instanceof ConnectionDropped) return;
      throw error;
    }
    const state = this.sendOutcome(portal.outcome, portal.resultFormats, {
      rowDescription: false,
      from: portal.cursor,
      limit: maxRows,
      strictBinary: portal.described !== true,
    });
    if (state === "suspended") portal.cursor += maxRows;
    else {
      portal.cursor = portal.outcome.empty ? 0 : portal.outcome.result.rows.length;
      await this.acknowledged();
    }
  }

  private close(body: ByteReader): void {
    const kind = String.fromCharCode(body.u8());
    const name = body.cstring();
    if (kind === "S") {
      this.prepared.delete(name);
      for (const [portalName, portal] of [...this.portals])
        if (portal.prepared.name === name) this.portals.delete(portalName);
    } else this.portals.delete(name);
    this.write(backend.closeComplete());
  }

  private async sync(): Promise<void> {
    this.skipUntilSync = false;
    if (!this.inTransaction) this.portals.clear();
    await this.acknowledged();
    this.readyForQuery();
  }
}

const command = (tag: string): Outcome => ({
  empty: false,
  result: { columns: [], columnTypes: [], rows: [], rowCount: 0, command: tag },
  tag,
});

class ConnectionDropped extends Error {
  constructor() {
    super("connection dropped by fault");
    this.name = "ConnectionDropped";
  }
}
