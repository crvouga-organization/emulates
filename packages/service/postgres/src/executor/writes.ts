import type { WithClause } from "../ast/nodes.ts";
import {
  checkChecks,
  checkNotNull,
  checkReferencedKey,
  checkUnique,
  checkWrittenForeignKeys,
  flushDeferredKeys,
  type ReferencingConstraint,
  referencedKey,
  referencingConstraints,
  referencingRows,
  rejectReferences,
} from "../constraints/enforce.ts";
import { pgError } from "../errors/error.ts";
import { recordTableWrite } from "../schema/statistics.ts";
import type { DatabaseState, TableData } from "../storage/database-state.ts";
import { replicaRole } from "../storage/guc.ts";
import { castTo } from "../types/cast.ts";
import { type Datum, tv } from "../types/value.ts";
import { columnDefault, computeGeneratedColumns } from "./column-values.ts";
import type { ExecEnv } from "./relation.ts";
import { withStatementRollback } from "./statement-rollback.ts";
import { newStatementCache } from "./subquery-plan.ts";
import {
  fireRowTriggers,
  fireStatementTriggers,
  flushConstraintTriggers,
  hasRowTriggers,
  type TriggerEvent,
} from "./triggers.ts";

/**
 * How the rows a statement writes get into their tables.
 *
 * Its queries read the database as the statement found it, WITH statements included
 * (https://www.postgresql.org/docs/18/queries-with.html#QUERIES-WITH-MODIFYING). Rows are stored one by
 * one: the BEFORE triggers of a row, and the constraints that compare it with others, see the ones
 * stored before it. What follows from a stored row waits until the statement has stored them all, and
 * then happens row by row: the referential actions on rows that reference it, the check of its own
 * foreign keys and its AFTER triggers. A referential action writes its rows like a statement of its
 * own, and what follows from those queues up behind the rest, so a chain of them needs no recursion.
 */
export class StatementWrites {
  /** The database as the statement found it. */
  readonly before: DatabaseState;
  /**
   * The rows written so far, by table and identity: kept when several parts of the statement write, as
   * only the first of them to come across a row changes it.
   */
  readonly written: Map<number, Set<number>> | null;
  readonly #writers = new Map<number, TableWriter>();
  readonly #waiting: Array<() => void> = [];

  constructor(before: DatabaseState, severalParts: boolean) {
    this.before = before;
    this.written = severalParts ? new Map() : null;
  }

  writer(env: ExecEnv, table: TableData): TableWriter {
    let writer = this.#writers.get(table.oid);
    if (!writer) {
      writer = new TableWriter(this, env, table);
      this.#writers.set(table.oid, writer);
    }
    return writer;
  }

  /** Have `work` done once every row of the statement is stored. */
  later(work: () => void): void {
    this.#waiting.push(work);
  }

  /** Do what has been waiting, and what that adds. */
  finish(): void {
    for (let i = 0; i < this.#waiting.length; i++) this.#waiting[i]!();
    this.#waiting.length = 0;
  }
}

/** Whether a WITH clause holds statements that write. */
export function writesInWith(clause: WithClause | null): boolean {
  return clause?.ctes.some((cte) => cte.query.type !== "select") ?? false;
}

/**
 * Run a statement that writes, as a whole or not at all, and everything that follows from what it
 * writes. A statement in the WITH clause of another one is part of that one.
 */
export function writing<T>(env: ExecEnv, clause: WithClause | null, run: (env: ExecEnv) => T): T {
  if (env.stmtCache?.writes) return run(env);
  return withStatementRollback(env, (before) => {
    const { state } = env.ctx;
    const writes = new StatementWrites(before, writesInWith(clause));
    const result = run({ ...env, stmtCache: { ...(env.stmtCache ?? newStatementCache()), writes } });
    writes.finish();
    if (state.pendingTriggers.length > 0) flushConstraintTriggers(state);
    flushDeferredKeys(state);
    return result;
  });
}

/** The writer of `table` in the statement `env` belongs to. */
export function writerOf(env: ExecEnv, table: TableData): TableWriter {
  return env.stmtCache!.writes!.writer(env, table);
}

/** A row a statement has read from a table it writes: what identifies it, and what it held. */
export interface StoredRow {
  readonly id: number;
  readonly row: Datum[];
}

/** One table as one statement writes it. */
export class TableWriter {
  readonly #writes: StatementWrites;
  readonly #env: ExecEnv;
  #table: TableData;
  /** the columns whose values are worked out from the others */
  readonly #generated: number[];
  readonly #references: boolean;
  readonly #referencing: readonly ReferencingConstraint[];
  /** whether something may follow from a row written by each event */
  readonly #consequences: Record<TriggerEvent, boolean>;
  /** by event, what its AFTER STATEMENT triggers are told; `turn` counts the times they were called for */
  readonly #statement = new Map<TriggerEvent, { oldRows: Datum[][]; newRows: Datum[][]; turn: number }>();

  constructor(writes: StatementWrites, env: ExecEnv, table: TableData) {
    this.#writes = writes;
    this.#env = env;
    this.#table = table;
    this.#generated = table.columns.flatMap((column, at) => (column.generated ? [at] : []));
    // foreign keys are enforced by triggers, which rest while a replica applies changes
    const enforced = !replicaRole(env.ctx.state);
    this.#referencing = enforced ? referencingConstraints(env, table) : [];
    this.#references = enforced && table.constraints.some((constraint) => constraint.kind === "foreign_key");
    const references = this.#references;
    const referencing = this.#referencing.length > 0;
    this.#consequences = {
      insert: references || hasRowTriggers(table, "after", "insert"),
      update: references || referencing || hasRowTriggers(table, "after", "update"),
      delete: referencing || hasRowTriggers(table, "after", "delete"),
    };
  }

  /** The table as it is now: triggers and functions the statement calls may have written to it as well. */
  get table(): TableData {
    const { schema, name } = this.#table;
    this.#table = this.#env.ctx.state.schemas.get(schema)?.tables.get(name) ?? this.#table;
    return this.#table;
  }

  #writable(): TableData {
    this.#table = this.#env.ctx.state.ensureWritableTableForDml(this.table);
    return this.#table;
  }

  /** Fire the BEFORE STATEMENT triggers, unless they have been for an earlier part of this statement. */
  beforeStatement(event: TriggerEvent): void {
    if (this.#table.triggers.length === 0 || this.#statement.has(event)) return;
    this.#statement.set(event, { oldRows: [], newRows: [], turn: 0 });
    fireStatementTriggers(this.#env, this.table, "before", event);
  }

  /**
   * Have the AFTER STATEMENT triggers fire once everything before them has happened. When more rows are
   * written by then, as referential actions do, they fire after those, and for all of them.
   */
  afterStatement(event: TriggerEvent, oldRows: readonly Datum[][], newRows: readonly Datum[][]): void {
    const told = this.#statement.get(event);
    if (!told) return;
    for (const row of oldRows) told.oldRows.push(row);
    for (const row of newRows) told.newRows.push(row);
    const turn = ++told.turn;
    this.#writes.later(() => {
      if (told.turn !== turn) return;
      this.#statement.delete(event);
      fireStatementTriggers(this.#env, this.table, "after", event, told);
    });
  }

  /** The row to insert once the BEFORE triggers have had their say; null when one of them drops it. */
  beforeInsert(row: Datum[]): Datum[] | null {
    return this.#before("insert", null, row);
  }

  /** The row to put in the place of `old`; null when that is to be left as it is. */
  beforeUpdate(old: StoredRow, row: Datum[]): Datum[] | null {
    if (hasRowTriggers(this.#table, "before", "update") && this.#locate(old, "updated") === null) return null;
    return this.#before("update", old.row, row);
  }

  #before(event: "insert" | "update", old: Datum[] | null, row: Datum[]): Datum[] | null {
    for (const at of this.#generated) row[at] = null;
    const result = fireRowTriggers(this.#env, this.table, "before", event, old, row).row;
    if (result && this.#generated.length > 0) computeGeneratedColumns(this.#env, this.table, result);
    return result;
  }

  /** Add a complete row that passes the constraints, and say where it is. */
  insert(row: Datum[]): number {
    const env = this.#env;
    const table = this.#writable();
    checkNotNull(env, table, row);
    checkChecks(env, table, row);
    checkUnique(env, table, row, table.rowCount());
    table.rowXmins.set(row, env.ctx.rowVersionXid());
    const position = table.appendRow(row);
    recordTableWrite(env.ctx.state, table, "insert", 1);
    this.#wrote("insert", table.rowId(position), null, row);
    return position;
  }

  /** Put a complete row that passes the constraints in the place of `old`; null when that is not there any more. */
  update(old: StoredRow, row: Datum[]): number | null {
    const env = this.#env;
    const position = this.#locate(old, "updated");
    if (position === null) return null;
    const table = this.#writable();
    checkNotNull(env, table, row);
    checkChecks(env, table, row);
    checkUnique(env, table, row, position);
    table.rowXmins.set(row, env.ctx.rowVersionXid());
    table.replaceRow(position, row);
    recordTableWrite(env.ctx.state, table, "update", 1);
    this.#wrote("update", old.id, old.row, row);
    return position;
  }

  /** Remove rows and return the ones that are gone: a BEFORE trigger may keep a row. */
  delete<R extends StoredRow>(rows: readonly R[]): R[] {
    const env = this.#env;
    const removed: R[] = [];
    if (hasRowTriggers(this.#table, "before", "delete")) {
      for (const old of rows) {
        if (this.#locate(old, "deleted") === null) continue;
        if (fireRowTriggers(env, this.table, "before", "delete", old.row, null).row === null) continue;
        const position = this.#locate(old, "deleted");
        if (position === null) continue;
        this.#writable().removeRow(position);
        removed.push(old);
      }
    } else {
      const positions: number[] = [];
      for (const old of rows) {
        const position = this.#locate(old, "deleted");
        if (position === null) continue;
        positions.push(position);
        removed.push(old);
      }
      if (positions.length > 0) this.#writable().removeRows(positions.sort((a, b) => a - b));
    }
    if (removed.length > 0) recordTableWrite(env.ctx.state, this.#table, "delete", removed.length);
    for (const { id, row } of removed) this.#wrote("delete", id, row, null);
    return removed;
  }

  /**
   * Where a row read earlier is; null when another part of the statement has changed it since. A trigger
   * or function that did is an error, as PostgreSQL cannot tell which of the two changes is wanted.
   */
  #locate({ id, row }: StoredRow, change: "updated" | "deleted"): number | null {
    const { table } = this;
    const position = table.positionOf(id);
    if (position >= 0 && table.rowAt(position) === row) return position;
    if (this.#writes.written?.get(table.oid)?.has(id)) return null;
    throw pgError(
      "misuse",
      `tuple to be ${change} was already modified by an operation triggered by the current command`,
      "27000",
    );
  }

  /** Note a row that has been written, and leave what follows from it for the end of the statement. */
  #wrote(event: TriggerEvent, id: number, old: Datum[] | null, row: Datum[] | null): void {
    const { written } = this.#writes;
    if (written) {
      const ids = written.get(this.#table.oid);
      if (ids) ids.add(id);
      else written.set(this.#table.oid, new Set([id]));
    }
    if (this.#consequences[event]) this.#writes.later(() => this.#follow(event, old, row));
  }

  #follow(event: TriggerEvent, old: Datum[] | null, row: Datum[] | null): void {
    const env = this.#env;
    if (old) for (const reference of this.#referencing) this.#act(reference, old, row);
    if (row && this.#references) checkWrittenForeignKeys(env, this.table, row, old);
    fireRowTriggers(env, this.table, "after", event, old, row);
  }

  /** The referential action on rows that reference `old`, which was removed or became `row`. */
  #act(reference: ReferencingConstraint, old: Datum[], row: Datum[] | null): void {
    const env = this.#env;
    const { table } = this;
    const { constraint } = reference;
    const key = referencedKey(table, constraint, old);
    if (key === null || (row && referencedKey(table, constraint, row) === key)) return;
    const referencing = this.#writes.writer(env, reference.table);
    const child = referencing.table;
    const current = { table: child, constraint };
    const action = (row ? constraint.onUpdate : constraint.onDelete) ?? "no_action";
    if (action === "no_action" || action === "restrict") {
      rejectReferences(env, current, key, action);
      return;
    }
    const ids = referencingRows(env, child, constraint, key);
    if (ids.length === 0) return;
    if (action === "cascade" && !row) {
      referencing.#react("delete", ids);
      return;
    }
    if (action === "cascade") {
      const values = constraint.columns.map((name, i): [number, Datum] => {
        const from = table.columnIndex(constraint.refColumns[i]!);
        const to = child.columnIndex(name);
        const value = tv(table.columns[from]!.type.id, row![from] ?? null);
        return [to, castTo(env.ctx, value, child.columns[to]!.type.id, { assignment: true }).v];
      });
      referencing.#react("update", ids, () => values);
      return;
    }
    const columns = (!row && constraint.onDeleteColumns) || constraint.columns;
    const values = (): [number, Datum][] =>
      columns.map((name) => {
        const at = child.columnIndex(name);
        return [at, action === "set_null" ? null : columnDefault(env, child.columns[at]!)];
      });
    referencing.#react("update", ids, values);
    // the default may be the very key that is gone
    if (action === "set_default") checkReferencedKey(env, referencing.table, constraint, key);
  }

  /** Write to rows of this table for a referential action. */
  #react(event: "update" | "delete", ids: readonly number[], values?: () => [number, Datum][]): void {
    this.beforeStatement(event);
    const { table } = this;
    const rows: StoredRow[] = [];
    for (const id of ids) {
      const position = table.positionOf(id);
      if (position >= 0) rows.push({ id, row: table.rowAt(position) });
    }
    if (!values) {
      const removed = this.delete(rows);
      this.afterStatement(
        event,
        removed.map(({ row }) => row),
        [],
      );
      return;
    }
    const oldRows: Datum[][] = [];
    const newRows: Datum[][] = [];
    for (const old of rows) {
      const next = old.row.slice();
      for (const [at, value] of values()) next[at] = value;
      const row = this.beforeUpdate(old, next);
      if (row === null || this.update(old, row) === null) continue;
      oldRows.push(old.row);
      newRows.push(row);
    }
    this.afterStatement(event, oldRows, newRows);
  }
}
