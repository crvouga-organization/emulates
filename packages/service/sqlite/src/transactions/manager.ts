import { SqliteError } from "../errors/index.ts";
import type { Prng } from "../runtime/prng.ts";
import type { DatabaseState } from "../storage/database-state.ts";

interface SavepointSnapshot {
  name: string;
  state: DatabaseState;
  prngState: bigint;
}

export class TransactionManager {
  readonly state: DatabaseState;
  readonly prng: Prng;
  private transactionSnapshot: DatabaseState | null = null;
  private transactionPrngState: bigint | null = null;
  private savepoints: SavepointSnapshot[] = [];
  /** What this transaction froze for its own snapshots. */
  private froze: { frozen: boolean }[] = [];
  private startedBySavepoint = false;
  /** Checks that have to pass before the transaction can end, by the schema they are about. */
  private deferred: { schema: string | null; check: (db: DatabaseState) => void }[] = [];

  constructor(state: DatabaseState, prng: Prng) {
    this.state = state;
    this.prng = prng;
  }

  get inTransaction(): boolean {
    return this.transactionSnapshot !== null;
  }

  /** Have `check` run before the transaction is committed, for what `db` has by then. */
  later(db: DatabaseState, check: (db: DatabaseState) => void): void {
    const attached = [...this.state.attached].find(([, { state }]) => state === db);
    this.deferred.push({ schema: attached?.[0] ?? null, check });
  }

  private checkDeferred(): void {
    for (const { schema, check } of this.deferred) check(this.state.databaseForSchema(schema));
  }

  begin(): void {
    if (this.inTransaction) {
      throw new SqliteError("cannot start a transaction within a transaction", "transaction", "SQLITE_ERROR");
    }
    this.froze = this.state.freezeShared();
    this.transactionSnapshot = this.state.cloneShallow();
    this.transactionPrngState = this.prng.getState();
    this.savepoints = [];
    this.startedBySavepoint = false;
  }

  commit(): void {
    this.requireTransaction("cannot commit - no transaction is active");
    this.checkDeferred();
    this.end();
  }

  private end(): void {
    this.transactionSnapshot = null;
    this.transactionPrngState = null;
    this.savepoints = [];
    this.startedBySavepoint = false;
    this.deferred = [];
    for (const part of this.froze) part.frozen = false;
    this.froze = [];
  }

  rollback(savepoint?: string): void {
    if (savepoint === undefined) this.requireTransaction("cannot rollback - no transaction is active");
    // SQLite keeps total_changes / last_insert_rowid / changes across ROLLBACK
    // (and ROLLBACK TO); only row/schema state is restored.
    const preserved = {
      totalChanges: this.state.totalChanges,
      changes: this.state.changes,
      lastInsertRowid: this.state.lastInsertRowid,
    };
    if (savepoint !== undefined) {
      const index = this.findSavepoint(savepoint);
      const snapshot = this.savepoints[index];
      if (!snapshot) throw new SqliteError(`no such savepoint: ${savepoint}`, "transaction", "SQLITE_ERROR");
      // Clone — adopting would alias live state with the savepoint snapshot Map.
      this.state.replaceWith(snapshot.state);
      this.prng.setState(snapshot.prngState);
      this.state.totalChanges = preserved.totalChanges;
      this.state.changes = preserved.changes;
      this.state.lastInsertRowid = preserved.lastInsertRowid;
      this.savepoints.splice(index + 1);
      return;
    }

    const snapshot = this.transactionSnapshot;
    const prngState = this.transactionPrngState;
    if (!snapshot || prngState === null) {
      throw new SqliteError("cannot rollback - no transaction is active", "transaction", "SQLITE_ERROR");
    }
    this.state.replaceWith(snapshot, { adopt: true });
    this.prng.setState(prngState);
    this.state.totalChanges = preserved.totalChanges;
    this.state.changes = preserved.changes;
    this.state.lastInsertRowid = preserved.lastInsertRowid;
    this.end();
  }

  savepoint(name: string): void {
    this.froze.push(...this.state.freezeShared());
    if (!this.inTransaction) {
      this.transactionSnapshot = this.state.cloneShallow();
      this.transactionPrngState = this.prng.getState();
      this.startedBySavepoint = true;
    }
    this.savepoints.push({
      name,
      state: this.state.cloneShallow(),
      prngState: this.prng.getState(),
    });
  }

  release(name: string): void {
    const index = this.findSavepoint(name);
    // To release the savepoint that began the transaction is to commit it.
    if (this.startedBySavepoint && index === 0) this.commit();
    else this.savepoints.splice(index);
  }

  /** Whether `name` is still on the savepoint stack of the open transaction. */
  hasSavepoint(name: string): boolean {
    const normalized = name.toLowerCase();
    return this.inTransaction && this.savepoints.some((savepoint) => savepoint.name.toLowerCase() === normalized);
  }

  private findSavepoint(name: string): number {
    const normalized = name.toLowerCase();
    for (let index = this.savepoints.length - 1; index >= 0; index--) {
      const savepoint = this.savepoints[index];
      if (savepoint && savepoint.name.toLowerCase() === normalized) return index;
    }
    throw new SqliteError(`no such savepoint: ${name}`, "transaction", "SQLITE_ERROR");
  }

  private requireTransaction(message: string): void {
    if (!this.inTransaction) throw new SqliteError(message, "transaction", "SQLITE_ERROR");
  }
}
