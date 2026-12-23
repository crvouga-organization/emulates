/** What `FOR UPDATE | NO KEY UPDATE | SHARE | KEY SHARE [OF t, ...]` of a SELECT applies to. */

import type { Expr, FromItem, RowLockClause, SelectStmt } from "../ast/nodes.ts";
import { pgError } from "../errors/error.ts";
import { inferColumnName } from "./relation.ts";
import { collectCalls, findNestedSrfCall } from "./select.ts";

/** An item of the FROM clause, by the name `OF` knows it by. */
export type RowLockItem = { readonly ref: string } & (
  | { readonly kind: "relation"; readonly name: string[]; readonly colAliases: string[] | null }
  | { readonly kind: "subquery"; readonly query: SelectStmt }
  /** no rows of a table: skipped, or refused when `OF` names it */
  | { readonly kind: "WITH query" | "function" | "table function" }
);

/** The items a SELECT's own FROM clause joins, in order. */
export function rowLockItems(stmt: SelectStmt): RowLockItem[] {
  if (stmt.body.type !== "select_core") return [];
  const ctes = new Set(stmt.with?.ctes.map((cte) => cte.name));
  const itemsOf = (item: FromItem): RowLockItem[] => {
    switch (item.type) {
      case "from_join":
        return [...itemsOf(item.left), ...itemsOf(item.right)];
      case "from_table": {
        const { name, colAliases } = item;
        const ref = item.alias ?? name[name.length - 1]!;
        if (name.length === 1 && ctes.has(name[0]!)) return [{ ref, kind: "WITH query" }];
        return [{ ref, kind: "relation", name, colAliases }];
      }
      case "from_subquery":
        return [{ ref: item.alias ?? "", kind: "subquery", query: item.query }];
      case "from_func":
        return [{ ref: item.alias ?? inferColumnName(item.call), kind: "function" }];
      case "from_json_table":
        return [{ ref: item.alias ?? "json_table", kind: "table function" }];
    }
  };
  return stmt.body.from.flatMap(itemsOf);
}

const refusal = (message: string) => pgError("feature_not_supported", message, "0A000");

/**
 * PostgreSQL's transformLockingClause: a locking clause needs result rows that are each made of one row
 * per table, and `OF` names tables and subqueries of the FROM clause. The clause reaches into subqueries.
 */
export function checkRowLocking(stmt: SelectStmt, clauses: readonly RowLockClause[]): void {
  for (const clause of clauses) {
    const label = `FOR ${clause.strength.toUpperCase()}`;
    const combined = combinedWith(stmt);
    if (combined) throw refusal(`${label} is not allowed with ${combined}`);
    if (stmt.body.type === "values") throw refusal(`${label} cannot be applied to VALUES`);
    const items = rowLockItems(stmt);
    for (const name of clause.of ?? []) {
      const item = items.find((candidate) => candidate.ref === name);
      if (!item) {
        throw pgError("undefined_table", `relation "${name}" in ${label} clause not found in FROM clause`, "42P01");
      }
      if (item.kind !== "relation" && item.kind !== "subquery") {
        throw refusal(`${label} cannot be applied to a ${item.kind}`);
      }
    }
    for (const item of items) {
      if (item.kind === "subquery" && (clause.of?.includes(item.ref) ?? true)) {
        checkRowLocking(item.query, [{ ...clause, of: null }]);
      }
    }
  }
}

/** The part of a query that makes a result row out of no row, or several rows, of its tables. */
function combinedWith(stmt: SelectStmt): string | null {
  const { body } = stmt;
  if (body.type === "setop") return "UNION/INTERSECT/EXCEPT";
  if (body.type !== "select_core") return null;
  if (body.distinct) return "DISTINCT clause";
  if (body.groupBy) return "GROUP BY clause";
  if (body.having) return "HAVING clause";
  const calls: Parameters<typeof collectCalls>[1] = { aggs: [], windows: [], groupings: [] };
  const targets: Expr[] = body.targets.flatMap(({ expr }) => (expr.type === "star" ? [] : [expr]));
  for (const expr of [...targets, ...stmt.orderBy.map((item) => item.expr)]) collectCalls(expr, calls);
  if (calls.aggs.length > 0) return "aggregate functions";
  if (calls.windows.length > 0) return "window functions";
  if (findNestedSrfCall(targets)) return "set-returning functions in the target list";
  return null;
}
