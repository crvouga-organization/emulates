import type { Expr, ResultColumn } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import type { RowShape } from "../storage/row-shape.ts";
import type { Clause, Names } from "./names.ts";

/** A result column, or one that a star stands for. */
export interface Output {
  /** Bound to the rows it is worked out from. */
  expr: Expr;
  /** As the statement has it, when it does. */
  written: Expr | null;
  alias: string | null;
  sourceSql?: string;
}

/** The result columns of SELECT or RETURNING. */
export function outputsOf(columns: readonly ResultColumn[], names: Names, clause: Clause): Output[] {
  const { shape } = names;
  return columns.flatMap((column): Output[] => {
    if (column.type === "expr") {
      const { expr, alias, sourceSql } = column;
      return [{ expr: names.bind(expr, clause), written: expr, alias, sourceSql }];
    }
    if (shape.cells.length === 0) throw new SqliteError("no tables specified", "other");
    if (column.table !== null && !shape.hasTable(column.table))
      throw new SqliteError(`no such table: ${column.table}`, "no_such_table");
    return shape.star(column.table).map((position) => ({ expr: names.columnAt(position), written: null, alias: null }));
  });
}

/** The names that the result columns have for whoever runs the statement. */
export const titlesOf = (outputs: readonly Output[], shape: RowShape): string[] =>
  outputs.map(
    ({ expr, written, alias, sourceSql }, index) =>
      alias ?? columnName(expr, written, shape) ?? sourceSql ?? `column${index + 1}`,
  );

/** The names that the queries around a SELECT know its result columns by, which are all different. */
export function namesOf(outputs: readonly Output[], shape: RowShape): string[] {
  const taken = new Set<string>();
  return outputs.map(({ expr, written, alias, sourceSql }, index) => {
    const number = `column${index + 1}`;
    const [bare, original] = [withoutCollation(expr), written && withoutCollation(written)];
    const name = alias ?? columnName(bare, original, shape) ?? sourceSql ?? number;
    const own = /^(true|false)$/i.test(name) ? number : name;
    let unique = own;
    for (let count = 1; taken.has(unique.toLowerCase()); count++) unique = `${own.replace(/:\d+$/, "")}:${count}`;
    taken.add(unique.toLowerCase());
    return unique;
  });
}

const withoutCollation = (expr: Expr): Expr => (expr.type === "collate" ? withoutCollation(expr.expr) : expr);

/** The name of a result column that is a column of FROM: the one it was declared with, however it is written here. */
function columnName(expr: Expr, written: Expr | null, shape: RowShape): string | null {
  // The hidden column `rank` of a full-text table is a function.
  if (expr.type === "function" && written?.type === "column") return expr.name;
  if (expr.type !== "column") return null;
  const cell = expr.position === undefined ? undefined : shape.cells[expr.position];
  // What USING merged was declared by neither table.
  if (cell && (cell.table !== null || written?.type !== "column")) return cell.name;
  return written?.type === "column" ? written.name : expr.name;
}
