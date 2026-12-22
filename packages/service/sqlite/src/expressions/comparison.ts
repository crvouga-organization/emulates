import type { ColumnRefExpr, Expr } from "../ast/nodes.ts";
import { compareWithCollation, normalizeForCollation } from "../types/collation.ts";
import { type SqlKey, sqlRowKey } from "../types/key.ts";
import {
  type Affinity,
  affinityFromTypeName,
  applyAffinity,
  compareSql,
  comparisonConversions,
  type SqlValue,
} from "../types/value.ts";
import type { ColumnTraits, EvalContext, ValueKinds } from "./context.ts";

/**
 * How two expressions compare: what each value is converted to first, and by which collation. That
 * is the same for every row. Whatever finds equal values goes by it, be it the evaluator, a join,
 * an IN or an index lookup, so they cannot disagree about what is equal.
 */
export interface Comparison {
  left: Affinity | null;
  right: Affinity | null;
  /** Absent for BINARY. */
  collation?: string;
}

/** What one side brings to a comparison. */
interface Operand {
  affinity: Affinity | null;
  explicit: string | null;
  /** Of the column the value comes from; null when it does not come from one. */
  inherited: string | null;
}

/** How `left <op> right` compares. A subquery has traits once it is bound or has run. */
export function comparisonOf(left: Expr, right: Expr, ctx: EvalContext): Comparison {
  return relate(operandOf(left, ctx), operandOf(right, ctx));
}

/** How the values of two row values compare, one by one. */
export function comparisonsOf(left: Expr, right: Expr, ctx: EvalContext): Comparison[] {
  const others = rowOperands(right, ctx);
  return rowOperands(left, ctx).map((operand, index) => relate(operand, others[index]!));
}

/** How `left IN (…)` compares, given the subquery's column. A listed value has no affinity of its own. */
export function membershipOf(left: Expr, column: ColumnTraits | undefined, ctx: EvalContext): Comparison {
  const own = operandOf(left, ctx);
  const other = valueOperand(column);
  const how = relate(own, other);
  // Unlike `=`, a subquery makes a number REAL for a REAL on the other side, even if it loses digits.
  if (own.affinity === null && other.affinity === "REAL") return { ...how, left: "REAL" };
  return column && own.affinity === "REAL" && other.affinity === null ? { ...how, right: "REAL" } : how;
}

/** How a column compares with another, the left one first. */
export function comparisonOfColumns(left: ColumnTraits, right: ColumnTraits): Comparison {
  return relate(columnOperand(left), columnOperand(right));
}

function relate(left: Operand, right: Operand): Comparison {
  const [leftConversion, rightConversion] = comparisonConversions(left.affinity, right.affinity);
  const collation = left.explicit ?? right.explicit ?? left.inherited ?? right.inherited ?? "BINARY";
  return {
    left: leftConversion,
    right: rightConversion,
    collation: collation.toUpperCase() === "BINARY" ? undefined : collation,
  };
}

const columnOperand = (column: ColumnTraits): Operand => ({
  affinity: column.affinity ?? null,
  explicit: null,
  inherited: column.collate ?? "BINARY",
});

/** A result column of a subquery used as a value: it keeps its affinity but not its collation. */
const valueOperand = (column: ColumnTraits | undefined): Operand => ({
  affinity: column?.affinity ?? null,
  explicit: null,
  inherited: null,
});

function operandOf(expr: Expr, ctx: EvalContext): Operand {
  return { affinity: affinityOf(expr, ctx), explicit: explicitCollation(expr), inherited: columnCollation(expr, ctx) };
}

function rowOperands(expr: Expr, ctx: EvalContext): Operand[] {
  if (expr.type === "row") return expr.values.map((value) => operandOf(value, ctx));
  return expr.type === "subquery" ? resultColumns(expr, ctx).map(valueOperand) : [operandOf(expr, ctx)];
}

/** What a result column keeps of its expression, for the query that reads it as a column. */
export function traitsOf(expr: Expr, ctx: EvalContext): ColumnTraits {
  return {
    affinity: affinityOf(expr, ctx) ?? undefined,
    typeName: originOf(expr, ctx)?.typeName,
    collate: collationOf(expr, ctx),
    kinds: kindsOf(expr, ctx),
  };
}

/** The column whose value an expression is, unchanged. */
const originOf = (expr: Expr, ctx: EvalContext): ColumnTraits | undefined =>
  expr.type === "column"
    ? describeColumn(ctx, expr)
    : expr.type === "subquery"
      ? resultColumns(expr, ctx)[0]
      : undefined;

const ANY: ValueKinds = { number: true, text: true };
const NUMBER: ValueKinds = { number: true, text: false };
const TEXT: ValueKinds = { number: false, text: true };
const NEITHER: ValueKinds = { number: false, text: false };

/** What values an expression may have, as SQLite judges it by the look of the expression. */
function kindsOf(expr: Expr, ctx: EvalContext): ValueKinds {
  switch (expr.type) {
    case "null":
      return NEITHER;
    case "literal":
      return typeof expr.value === "string" ? TEXT : expr.value instanceof Uint8Array ? NEITHER : NUMBER;
    case "collate":
      return kindsOf(expr.expr, ctx);
    case "unary":
      return expr.op === "+" ? kindsOf(expr.expr, ctx) : NUMBER;
    case "binary":
      return expr.op === "||" ? TEXT : expr.op === "->" || expr.op === "->>" ? ANY : NUMBER;
    case "case": {
      const results = [...expr.whens.map((branch) => branch.then), ...(expr.else ? [expr.else] : [])];
      const kinds = results.map((result) => kindsOf(result, ctx));
      return { number: kinds.some((kind) => kind.number), text: kinds.some((kind) => kind.text) };
    }
    case "column":
    case "cast":
    case "subquery": {
      const affinity = affinityOf(expr, ctx);
      return !affinity || affinity === "BLOB" ? ANY : affinity === "TEXT" ? TEXT : NUMBER;
    }
    case "like":
      return expr.not ? NUMBER : ANY;
    case "parameter":
    case "function":
    case "aggregate":
    case "window":
      return ANY;
    default:
      return NUMBER;
  }
}

/** The collation an expression sorts and groups by, or null for BINARY. */
export function collationOf(expr: Expr, ctx: EvalContext): string | null {
  return explicitCollation(expr) ?? columnCollation(expr, ctx);
}

/** The affinity of an expression in a comparison. Only a column, a CAST and a subquery have one. */
export function affinityOf(expr: Expr, ctx: EvalContext): Affinity | null {
  switch (expr.type) {
    case "column":
      return describeColumn(ctx, expr)?.affinity ?? null;
    case "cast":
      return affinityFromTypeName(expr.typeName);
    case "collate":
      return affinityOf(expr.expr, ctx);
    case "subquery":
      return resultColumns(expr, ctx)[0]?.affinity ?? null;
    default:
      return null;
  }
}

function columnCollation(expr: Expr, ctx: EvalContext): string | null {
  switch (expr.type) {
    case "column": {
      const column = describeColumn(ctx, expr);
      return column ? (column.collate ?? "BINARY") : null;
    }
    case "cast":
    case "collate":
      return columnCollation(expr.expr, ctx);
    case "unary":
      return expr.op === "+" ? columnCollation(expr.expr, ctx) : null;
    default:
      return null;
  }
}

/** The column a name means, searched for outward from a subquery to the queries around it. */
export function describeColumn(ctx: EvalContext, { table, name, position }: ColumnRefExpr): ColumnTraits | undefined {
  if (position !== undefined && ctx.describeAt) return ctx.describeAt(position);
  for (let scope: EvalContext | undefined = ctx; scope; scope = scope.parent) {
    const column = scope.describeColumn?.(table, name);
    if (column) return column;
  }
  return undefined;
}

/** Keep the result columns of a subquery once they are known, for {@link comparisonOf}. */
export function rememberColumns(subquery: Expr, columns: readonly ColumnTraits[], ctx: EvalContext): void {
  ctx.plan?.(subquery, () => columns);
}

/** What is known of the result columns of a subquery. */
export const resultColumns = (subquery: Expr, ctx: EvalContext): readonly ColumnTraits[] =>
  ctx.plan?.(subquery, (): readonly ColumnTraits[] => []) ?? [];

/** COLLATE name on `expr`, if any (does not walk column inheritance). */
export function explicitCollation(expr: Expr): string | null {
  switch (expr.type) {
    case "collate":
      return expr.collation;
    case "unary":
    case "cast":
    case "is_bool":
      return explicitCollation(expr.expr);
    case "binary":
      return explicitCollation(expr.left) ?? explicitCollation(expr.right);
    case "between":
      return explicitCollation(expr.expr) ?? explicitCollation(expr.lower) ?? explicitCollation(expr.upper);
    case "in":
      return explicitCollation(expr.expr) ?? (Array.isArray(expr.values) ? firstCollation(expr.values) : null);
    case "like":
      return explicitCollation(expr.expr) ?? explicitCollation(expr.pattern);
    case "case":
      return (
        (expr.base && explicitCollation(expr.base)) ??
        firstCollation(expr.whens.flatMap((branch) => [branch.when, branch.then])) ??
        (expr.else && explicitCollation(expr.else))
      );
    case "row":
      return firstCollation(expr.values);
    default:
      return null;
  }
}

function firstCollation(exprs: readonly Expr[]): string | null {
  for (const expr of exprs) {
    const collation = explicitCollation(expr);
    if (collation) return collation;
  }
  return null;
}

/** The order of two values, 0 when they are equal, or null when either is NULL. */
export function compareValues(left: SqlValue, right: SqlValue, how: Comparison): number | null {
  if (left === null || right === null) return null;
  const a = how.left ? applyAffinity(left, how.left) : left;
  const b = how.right ? applyAffinity(right, how.right) : right;
  if (typeof a === "number" && typeof b === "number") return a === b ? 0 : a < b ? -1 : a > b ? 1 : compareSql(a, b);
  return how.collation ? compareWithCollation(a, b, how.collation) : compareSql(a, b);
}

/** A key that values of one side share with exactly the values of the other side they equal; null if one is NULL. */
export function comparisonKey(values: readonly SqlValue[], how: readonly Comparison[], side: "left" | "right"): SqlKey {
  const forms: SqlValue[] = [];
  for (let index = 0; index < values.length; index++) {
    const value = values[index]!;
    if (value === null) return null;
    const { [side]: conversion, collation } = how[index]!;
    const converted = conversion ? applyAffinity(value, conversion) : value;
    forms.push(collation ? normalizeForCollation(converted, collation) : converted);
  }
  return sqlRowKey(forms);
}

/** The rows an IN looks among, which finds one by key instead of comparing with each. */
export class Members {
  private readonly keys = new Set<SqlKey>();
  private readonly withNull: (readonly SqlValue[])[] = [];

  constructor(
    private readonly rows: readonly (readonly SqlValue[])[],
    private readonly how: readonly Comparison[],
  ) {
    for (const row of rows) {
      const key = comparisonKey(row, how, "right");
      if (key === null) this.withNull.push(row);
      else this.keys.add(key);
    }
  }

  /** `row IN (…)`, or null when a NULL leaves that unknown. */
  includes(row: readonly SqlValue[]): boolean | null {
    const key = comparisonKey(row, this.how, "left");
    if (key !== null && this.keys.has(key)) return true;
    // A NULL leaves two rows undecided unless another of their values already differs.
    const undecided = key === null ? this.rows : this.withNull;
    return undecided.some((other) =>
      row.every((value, index) => (compareValues(value, other[index]!, this.how[index]!) ?? 0) === 0),
    )
      ? null
      : false;
  }
}
