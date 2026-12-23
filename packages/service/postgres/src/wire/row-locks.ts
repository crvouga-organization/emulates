import type { RowLockClause, SelectStmt } from "../ast/nodes.ts";
import { rowLockItems } from "../executor/row-locks.ts";
import type { DatabaseState, TableData } from "../storage/database-state.ts";
import type { RowLockMode } from "./lock-modes.ts";

/** One FROM item whose rows a SELECT locks. */
export interface RowLockTarget {
  /** null for a view or a subquery, whose rows are known only by what the query returns of them */
  readonly table: TableData | null;
  readonly name: string;
  /** the columns of `table` that tell its rows apart, and where the planned query returns the first of them */
  readonly columns: readonly string[];
  readonly at: number;
  /** `columns` are the primary key; a table without one has all of its columns there */
  readonly keyed: boolean;
  readonly mode: RowLockMode;
  readonly wait: RowLockClause["wait"];
}

export interface RowLockPlan {
  /** the statement, returning `keys` more columns after its own: the identity of the rows to lock */
  readonly query: SelectStmt;
  readonly keys: number;
  readonly targets: readonly RowLockTarget[];
}

const MODES: Record<RowLockClause["strength"], RowLockMode> = {
  update: "update",
  "no key update": "no_key_update",
  share: "row_share",
  "key share": "key_share",
};
const WEAKEST_FIRST: readonly RowLockClause["strength"][] = ["key share", "share", "no key update", "update"];
const PATIENT_FIRST: readonly RowLockClause["wait"][] = ["wait", "skip locked", "nowait"];

/** The last of `order` among `values`: PostgreSQL's pick when several clauses cover one table. */
const strongest = <T>(order: readonly T[], values: readonly T[]): T =>
  order[Math.max(...values.map((value) => order.indexOf(value)))]!;

/**
 * Which rows a SELECT locks. The tables come from the parsed FROM clause and `OF`, never from the text (#1350),
 * and their keys from the same run of the query, so that a result row and the rows it is made of stay together.
 */
export const planRowLocks = (
  state: DatabaseState,
  stmt: SelectStmt,
  clauses: readonly RowLockClause[],
): RowLockPlan => {
  const { body } = stmt;
  // the engine refuses a locking clause here
  if (body.type !== "select_core") return { query: stmt, keys: 0, targets: [] };
  const targets: RowLockTarget[] = [];
  const keys: (typeof body.targets)[number][] = [];
  for (const item of rowLockItems(stmt)) {
    if (item.kind !== "relation" && item.kind !== "subquery") continue;
    const applied = clauses.filter((clause) => clause.of?.includes(item.ref) ?? true);
    if (applied.length === 0) continue;
    const mode =
      MODES[
        strongest(
          WEAKEST_FIRST,
          applied.map((clause) => clause.strength),
        )
      ];
    const wait = strongest(
      PATIENT_FIRST,
      applied.map((clause) => clause.wait),
    );
    const table = item.kind === "relation" ? state.findTable(item.name) : null;
    const name = item.kind === "relation" ? item.name.join(".") : item.ref;
    const columns: string[] = [];
    const at = keys.length;
    const primary = table?.constraints.find((constraint) => constraint.kind === "primary_key")?.columns;
    if (table && item.kind === "relation") {
      table.columns.forEach((column, index) => {
        if (primary && !primary.includes(column.name)) return;
        columns.push(column.name);
        keys.push({
          expr: { type: "colref", parts: [item.ref, item.colAliases?.[index] ?? column.name] },
          // a name of its own: ORDER BY must not take it for one of the query's columns
          alias: `emulates row lock ${keys.length}`,
        });
      });
    }
    targets.push({ table, name, columns, keyed: primary !== undefined, at, mode, wait });
  }
  return { query: { ...stmt, body: { ...body, targets: [...body.targets, ...keys] } }, keys: keys.length, targets };
};
