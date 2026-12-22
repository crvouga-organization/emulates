import type { IndexedColumn } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import type { ExecutionEnv } from "../executor/env.ts";
import { contextOf } from "../executor/generated.ts";
import type { EvalContext } from "../expressions/context.ts";
import { evalExpr } from "../expressions/eval.ts";
import type { IndexInfo } from "../storage/database-state.ts";
import type { Row } from "../storage/row.ts";
import type { Table } from "../storage/table.ts";
import { normalizeForCollation } from "../types/collation.ts";
import { isTruthySql, type SqlValue } from "../types/value.ts";

/**
 * Works out the key of a row in an index, or null when the WHERE of the index leaves the row out.
 * `context` gives the row to expressions; most indexes have none and never ask for it.
 */
export type KeyReader = (row: Row, context: () => EvalContext) => SqlValue[] | null;

type Keyed = Pick<IndexInfo, "columns" | "where">;

export function keyReader({ columns, where }: Keyed, table: Table): KeyReader {
  const parts = columns.map(({ name, expr, collate }) => {
    const offset = expr ? undefined : storedOffset(name, table);
    const collation = collate ?? "BINARY";
    return { offset, expr: expr ?? { type: "column" as const, table: null, name }, collation };
  });
  return (row, context) => {
    if (where && isTruthySql(evalExpr(where, context())) !== true) return null;
    return parts.map(({ offset, expr, collation }) =>
      normalizeForCollation(offset === undefined ? evalExpr(expr, context()) : (row.values[offset] ?? null), collation),
    );
  };
}

/** The columns that alone decide the key of a row, or null when expressions take part in it. */
export function keyColumns({ columns, where }: Keyed, table: Table): number[] | null {
  if (where) return null;
  const offsets: number[] = [];
  for (const { name, expr } of columns) {
    const offset = expr ? undefined : storedOffset(name, table);
    if (offset === undefined) return null;
    offsets.push(offset);
  }
  return offsets;
}

/** Where rows keep the value of a column. No row has one for a VIRTUAL generated column. */
function storedOffset(name: string, table: Table): number | undefined {
  const offset = table.columnOffset(name.toLowerCase());
  return offset === undefined || table.virtualColumns.includes(offset) ? undefined : offset;
}

/** Fill an index from the rows of its table. */
export function rebuildIndex(index: IndexInfo, table: Table, env: ExecutionEnv): void {
  const keyOf = keyReader(index, table);
  index.store.clear();
  for (const row of table.scan()) {
    const key = keyOf(row, contextOf(table, row, env));
    if (!key) continue;
    if (index.unique && index.store.lookup(key).length > 0) throw notUnique(table, index.columns, index.name);
    index.store.insert(key, row.rowid, index.unique);
  }
}

/** The error for a second row with the same values in the columns of a unique index. */
export function notUnique(
  table: Table,
  columns: readonly IndexedColumn[],
  indexName: string,
  code = "SQLITE_CONSTRAINT_UNIQUE",
): SqliteError {
  const what = columns.some((column) => column.expr)
    ? `index '${indexName}'`
    : columns.map((column) => `${table.name}.${column.name}`).join(", ");
  return new SqliteError(`UNIQUE constraint failed: ${what}`, "constraint_unique", code);
}
