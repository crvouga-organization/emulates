import type { ColumnRefExpr, Expr, SelectStmt } from "../ast/nodes.ts";
import type { Relation } from "../executor/relation.ts";
import type { FunctionContext, FunctionRegistry } from "../functions/registry.ts";
import type { Affinity, SqlValue } from "../types/value.ts";
import type { FullTextRow } from "../vtable/fts/full-text-row.ts";
import type { FtsKind } from "../vtable/fts/options.ts";

/** What a comparison takes from a column besides its value. */
export interface ColumnTraits {
  affinity?: Affinity;
  /** The type that the column was declared with, however many queries it came through. */
  typeName?: string | null;
  collate?: string | null;
  /** Whether a result column may have numbers, and whether it may have text, going by its expression. */
  kinds?: ValueKinds;
  /** Of the hidden column that has the name of its full-text table, and stands for that: the module of the table. */
  fullText?: FtsKind;
  /** Of the hidden column `rank`: the name of the one that stands for the table. */
  rankOf?: string;
}

export interface ValueKinds {
  number: boolean;
  text: boolean;
}

/** Column / parameter / function resolution used by {@link evalExpr}. */
export interface EvalContext {
  resolveColumn(table: string | null, name: string): SqlValue;
  /** {@link resolveColumn}, with `undefined` instead of an error when this scope has no such column. */
  findColumn?(table: string | null, name: string): SqlValue | undefined;
  /** The traits of a column of this scope; `undefined` when it has no such column. */
  describeColumn?(table: string | null, name: string): ColumnTraits | undefined;
  getParameter(name: string | number): SqlValue;
  /** The value of a column whose place in the row is known. */
  at?(position: number): SqlValue;
  describeAt?(position: number): ColumnTraits | undefined;
  /** What an aggregate or window function gave for the row, by its expression. */
  computed?: { get(expr: Expr): SqlValue | undefined };
  /** Execute a scalar, IN, or EXISTS subquery, for no more than `limit` rows. */
  executeSelect?(select: SelectStmt, limit?: number): Relation;
  /** What `make` works out about a node of the statement. Kept for as long as the statement runs. */
  note?<T extends object>(node: object, make: () => T): T;
  /** The same for what depends on the schema alone. Kept for the next runs of the statement too. */
  plan?<T extends object>(node: object, make: () => T): T;
  /** Whether MATCH finds the current row by the text, for a column of a full-text table or the one that stands for it. */
  matchFts?(column: ColumnRefExpr, text: string): boolean;
  /** The current row of the full-text table that a column stands for. */
  fullTextRow?(column: ColumnRefExpr): FullTextRow;
  /** When set, RAISE() is allowed in expression evaluation. */
  raise?: (action: "IGNORE" | "ABORT" | "FAIL" | "ROLLBACK", message?: string) => never;
  /** Context used to resolve correlated column references. */
  parent?: EvalContext;
  /** Optional per-database function registry and database hooks. */
  functions?: FunctionRegistry;
  functionContext?: FunctionContext;
}
