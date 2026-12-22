import { SqliteError } from "../errors/index.ts";
import type { EvalContext } from "../expressions/context.ts";
import { evalExpr } from "../expressions/eval.ts";
import type { Row } from "../storage/row.ts";
import type { Table } from "../storage/table.ts";
import { applyAffinity, type SqlValue } from "../types/value.ts";
import type { ExecutionEnv } from "./env.ts";
import { type ScopeRow, StoredRow } from "./rows.ts";

/**
 * The values of `row` with those of the generated columns at `offsets`, and of any that they use.
 * SQLite lets one use another wherever it stands in the table, as long as none needs itself.
 */
export function generateValues(table: Table, row: Row, offsets: Iterable<number>, env: ExecutionEnv): SqlValue[] {
  const values = row.values.slice();
  const pending = new Set(offsets);
  for (const offset of table.virtualColumns) pending.add(offset);
  const running = new Set<number>();
  const shape = table.shape(table.name);
  const generate = (offset: number): void => {
    const column = table.columns[offset]!;
    if (running.has(offset)) throw new SqliteError(`generated column loop on "${column.name}"`, "other");
    running.add(offset);
    values[offset] = applyAffinity(evalExpr(column.generated!.expr, ctx), column.affinity);
    running.delete(offset);
    pending.delete(offset);
  };
  const scope: ScopeRow = {
    shape,
    at: (position) => {
      if (position === shape.rowidAt) return row.rowid;
      if (pending.has(position)) generate(position);
      return values[position] ?? null;
    },
    from: () => row,
    put: () => {},
    keep: () => scope,
  };
  const ctx = env.createEvalContext(scope);
  for (const offset of offsets) if (pending.has(offset)) generate(offset);
  return values;
}

/** `row` with the values of its VIRTUAL generated columns, for whoever reads all of it. */
export const completeRow = (table: Table, row: Row, env: ExecutionEnv): Row =>
  table.virtualColumns.length === 0
    ? row
    : { rowid: row.rowid, values: generateValues(table, row, table.virtualColumns, env) };

/** What gives a row to the expressions of the schema: constraints and indexes. It is made when the first one asks. */
export function contextOf(table: Table, row: Row, env: ExecutionEnv): () => EvalContext {
  let context: EvalContext | undefined;
  return () => {
    context ??= env.createEvalContext(new StoredRow(table.shape(table.name), completeRow(table, row, env)));
    return context;
  };
}
