import type { DeleteStmt, TableRef, UpdateStmt } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import { type DatabaseState, splitQualifiedName } from "../storage/database-state.ts";
import type { Row, Rowid } from "../storage/row.ts";
import type { RowShape } from "../storage/row-shape.ts";
import type { ExecutionEnv, RowContext } from "./env.ts";
import { From, type Join } from "./join.ts";
import { Names } from "./names.ts";
import type { ResultSet } from "./result.ts";
import { Returning } from "./returning.ts";
import { StoredRow } from "./rows.ts";
import { atomically, type Outcome, writeStatement } from "./statement.ts";
import { Assignments, type Target, targetOf } from "./target.ts";
import type { Changes } from "./triggers.ts";
import { ViewWriter } from "./view-writer.ts";
import { VirtualWriter } from "./virtual-writer.ts";
import { Writer } from "./writer.ts";

export function executeUpdate(stmt: UpdateStmt, env: ExecutionEnv): ResultSet {
  return writeStatement(stmt, env, () => {
    const target = targetOf(stmt.table, "UPDATE", env);
    const plan = env.plan(stmt, () => new ChangePlan(stmt, target, env));
    const assignments = plan.assignments!;
    if (target instanceof Writer) target.check("UPDATE", assignments.places);
    const policy = env.policy ?? stmt.or;
    const write = ({ written }: Outcome): void => {
      if (stmt.from) {
        // Of several rows that go with one of the target, the last counts.
        const found = new Map<Rowid, { row: Row; changes: Changes }>();
        plan.each(env, (row, ctx) => found.set(row.rowid, { row, changes: assignments.evaluate(ctx, target) }));
        env.writing(() => {
          for (const { row, changes } of inTableOrder([...found.values()], ({ row }) => row, target)) {
            const current = target.current(row);
            if (current) target.update(current, changes, policy, written);
          }
        });
        return;
      }
      const rows = plan.rows(env, target);
      const ctx = env.createCursor(plan.shape);
      env.writing(() => {
        for (const row of rows) {
          const current = target.current(row);
          if (!current) continue;
          ctx.row = new StoredRow(plan.shape, target.complete(current));
          target.update(current, assignments.evaluate(ctx, target), policy, written);
        }
      });
    };
    return { target, returning: plan.returning, write };
  });
}

export function executeDelete(stmt: DeleteStmt, env: ExecutionEnv): ResultSet {
  return writeStatement(stmt, env, () => {
    const target = targetOf(stmt.table, "DELETE", env);
    const plan = env.plan(stmt, () => new ChangePlan(stmt, target, env));
    const policy = env.policy ?? stmt.or;
    if (target instanceof Writer) target.check("DELETE");
    const write = (outcome: Outcome): void => {
      const all = target instanceof Writer && !stmt.where && !plan.returning ? target.clear() : null;
      if (all !== null) {
        outcome.changes = all;
        return;
      }
      const rows = plan.rows(env, target);
      env.writing(() => {
        for (const row of rows) {
          const current = target.current(row);
          if (current) target.delete(current, policy, outcome.written);
        }
      });
    };
    return { target, returning: plan.returning, write };
  });
}

/** What an UPDATE or DELETE does, as far as its text and the schema say. */
class ChangePlan {
  readonly shape: RowShape;
  readonly assignments: Assignments | null = null;
  readonly returning: Returning | null;
  private readonly join: Join;

  constructor(stmt: UpdateStmt | DeleteStmt, target: Target, env: ExecutionEnv) {
    const { schema, bare } = splitQualifiedName(stmt.table);
    const item: TableRef = { type: "table", schema, name: bare, alias: stmt.alias, target: true };
    const from = new From(stmt.type === "update" && stmt.from ? [item, stmt.from] : [item], env, undefined);
    const names = new Names(env, env.createCursor(from.shape));
    this.shape = from.shape;
    if (stmt.type === "update") this.assignments = new Assignments(stmt.set, names, target);
    if (target instanceof ViewWriter) target.check(this.assignments?.places);
    const where = stmt.where ? [names.bind(stmt.where)] : [];
    if (target instanceof VirtualWriter && stmt.returning.length > 0)
      throw new SqliteError(`${stmt.type.toUpperCase()} RETURNING is not available on virtual tables`, "other");
    this.returning = stmt.returning.length > 0 ? new Returning(stmt.returning, target, env) : null;
    this.join = from.plan(names, where);
  }

  /** Calls `visit` with each row of the target that the statement is about. */
  each(env: ExecutionEnv, visit: (row: Row, ctx: RowContext) => void): void {
    const ctx = env.createCursor(this.shape);
    env.reading(() =>
      this.join.read(ctx).each(() => {
        const row = ctx.row!.from(0);
        if (row) visit(row, ctx);
        return false;
      }),
    );
  }

  /** All of them, before any is written. */
  rows(env: ExecutionEnv, target: Target): Row[] {
    const rows: Row[] = [];
    this.each(env, (row) => rows.push(row));
    return inTableOrder(rows, (row) => row, target);
  }
}

/**
 * SQLite notes the rows before it writes any, which puts them in the order of the table, whatever index
 * they were found with. It decides which of them a unique key is free for when several move along it.
 */
function inTableOrder<T>(items: T[], rowOf: (item: T) => Row, target: Target): T[] {
  if (!(target instanceof Writer)) return items;
  const { table } = target;
  return items.sort((left, right) => table.compareRows(rowOf(left), rowOf(right)));
}

/** DROP TABLE deletes the rows first, as those of other tables may name them. That fires no triggers of the table. */
export function deleteForDrop(name: string, db: DatabaseState, env: ExecutionEnv): void {
  atomically(env, () => {
    const writer = new Writer(env, db, name);
    if (!writer.rules.isReferenced) return;
    for (const row of writer.table.scan()) {
      const current = writer.current(row);
      if (current) writer.remove(current);
    }
  });
}
