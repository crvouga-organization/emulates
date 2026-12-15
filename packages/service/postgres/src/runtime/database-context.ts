import type { AdvisoryLockKey, DatabaseState } from "../storage/database-state.ts";

/** A backend of the server, as pg_stat_activity lists it. */
export type BackendActivity = {
  pid: number;
  databaseName: string;
  applicationName: string;
  /** `active`, `idle`, `idle in transaction`, `idle in transaction (aborted)` */
  state: string;
  /** waiting on a lock another backend holds */
  waiting: boolean;
  /** the client end of its TCP socket; absent for a connection without one (web streams) */
  clientAddr?: string;
  clientPort?: number;
};

/** An advisory lock a wire session holds or waits for, as pg_locks lists it. */
export type AdvisoryLockEntry = {
  pid: number;
  databaseName: string;
  key: AdvisoryLockKey;
  mode: "exclusive" | "share";
  granted: boolean;
};

export type RelationLockEntry = { pid: number; databaseName: string; relation: number; mode: string; granted: boolean };

export type DatabaseCatalogContext = {
  nextSequenceValue?: (sequence: import("../storage/database-state.ts").SequenceData, allocate: () => bigint) => bigint;
  indexBuilds?: () => readonly import("../schema/statistics.ts").IndexBuildProgress[];
  allocateOid?: () => number;
  allocateXid?: () => number;
  relationLocks?: () => readonly RelationLockEntry[];
  name: string;
  names: () => readonly string[];
  /** The wire server's sessions; absent for an engine used on its own (one backend). */
  backends?: () => readonly BackendActivity[];
  /** pid of the session running the current statement */
  currentPid?: () => number;
  /** pg_blocking_pids: the sessions holding a lock `pid` waits for */
  blockingPids?: (pid: number) => readonly number[];
  /** pg_locks: the advisory locks of every session (the engine on its own lists its own instead) */
  advisoryLocks?: () => readonly AdvisoryLockEntry[];
  /** pg_cancel_backend / pg_terminate_backend for another session: false when there is no such session */
  signalBackend?: (pid: number, signal: "cancel" | "terminate") => boolean;
  /** Logical replication of the wire server: slots, the WAL position and logical messages. */
  replication?: ReplicationHooks;
};

/** A replication slot, as pg_replication_slots lists it. */
export type ReplicationSlotInfo = {
  slotName: string;
  plugin: string;
  databaseOid: number;
  database: string;
  temporary: boolean;
  activePid: number | null;
  catalogXmin: number | null;
  restartLsn: string | null;
  confirmedFlushLsn: string | null;
  /** `reserved`, or `lost` once the slot exceeded its retention cap */
  walStatus: string;
  safeWalSize: bigint | null;
  /** PG-epoch micros */
  inactiveSince: bigint | null;
  invalidationReason: string | null;
};

export type ReplicationHooks = {
  slots: () => readonly ReplicationSlotInfo[];
  /** pg_current_wal_lsn() and friends, as `X/X` text */
  currentLsn: () => string;
  /** pg_logical_emit_message: the message's LSN */
  emitMessage: (transactional: boolean, prefix: string, content: Uint8Array, flush: boolean) => string;
  /** pg_create_logical_replication_slot: the slot name and its consistent point */
  createSlot: (name: string, plugin: string, temporary: boolean) => { slotName: string; lsn: string };
  /** pg_drop_replication_slot */
  dropSlot: (name: string) => void;
};

/**
 * Where the context lives on the engine it belongs to. A registry symbol, not a module-level map: the
 * engine's modules can be loaded more than once (separately bundled entry points, two installed
 * copies), and the copy that serves a database must see what the copy that attached it wrote, or
 * current_database() falls back to `postgres` (#1278).
 */
const CONTEXT = Symbol.for("emulates.postgres.databaseCatalogContext");
type WithContext = { [CONTEXT]?: DatabaseCatalogContext };
const fallback: DatabaseCatalogContext = { name: "postgres", names: () => ["postgres"] };

/** @internal Wire-cluster catalog metadata used by SQL functions and catalog views. */
export function databaseCatalogContext(state: DatabaseState): DatabaseCatalogContext {
  return (state as WithContext)[CONTEXT] ?? fallback;
}

/** @internal Attach an engine to its owning wire cluster. */
export function setDatabaseCatalogContext(state: DatabaseState, context: DatabaseCatalogContext): void {
  // Not enumerable, so nothing that walks the state's own fields (clones, snapshots) carries it along.
  Object.defineProperty(state, CONTEXT, { value: context, configurable: true, writable: true, enumerable: false });
}
