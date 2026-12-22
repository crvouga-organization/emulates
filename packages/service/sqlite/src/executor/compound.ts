import type { CompoundTail, Expr, LimitClause, SelectStmt } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import type { EvalContext } from "../expressions/context.ts";
import { exprEquals } from "../expressions/equals.ts";
import { evalExpr } from "../expressions/eval.ts";
import { type CellInfo, RowShape } from "../storage/row-shape.ts";
import { normalizeForCollation } from "../types/collation.ts";
import { type SqlKey, sqlRowKey } from "../types/key.ts";
import { type Affinity, numberOf, type SqlValue } from "../types/value.ts";
import type { ExecutionEnv, Need, Query } from "./env.ts";
import { Names } from "./names.ts";
import { compareSortKeys, Sorter, type SortTerm, sortKey, sortTerm } from "./order.ts";
import { Relation } from "./relation.ts";

export type CompoundOp = CompoundTail["op"];

/** The SELECTs of a compound without what belongs to all of them, and how each combines with those before it. */
export function splitCompound(select: SelectStmt): { op: CompoundOp | null; select: SelectStmt }[] {
  const arms: { op: CompoundOp | null; select: SelectStmt }[] = [];
  let op: CompoundOp | null = null;
  for (let arm: SelectStmt | null = select; arm; ) {
    const tail: CompoundTail | null = arm.compound;
    arms.push({ op, select: { ...arm, with: null, compound: null, orderBy: [], limit: null } });
    op = tail?.op ?? null;
    arm = tail?.select ?? null;
  }
  return arms;
}

/** Throws unless the SELECTs around `op` have as many columns as each other. */
export function checkWidths(op: CompoundOp, left: number, right: number): void {
  if (left === right) return;
  throw new SqliteError(
    `SELECTs to the left and right of ${op} do not have the same number of result columns`,
    "other",
  );
}

/** One of the SELECTs of a compound, and how it combines with those before it. */
interface Arm {
  op: CompoundOp | null;
  query: Query;
}

/** SELECTs that UNION, INTERSECT and EXCEPT put together, from left to right. */
export class CompoundQuery implements Query {
  readonly columns: readonly CellInfo[];
  readonly titles: readonly string[];
  readonly needs: readonly Need[];
  readonly varies: boolean;
  private readonly arms: readonly Arm[];
  private readonly order: ReturnType<typeof orderOfColumns>;
  private readonly limits: Limits;

  constructor(select: SelectStmt, env: ExecutionEnv, prepare: (select: SelectStmt) => Query) {
    const arms = splitCompound(select).map((arm) => ({ op: arm.op, query: prepare(arm.select) }));
    const queries = arms.map((arm) => arm.query);
    const [first] = queries as [Query, ...Query[]];
    for (const { op, query } of arms) if (op) checkWidths(op, first.columns.length, query.columns.length);
    this.arms = arms;
    this.columns = first.columns.map((column, index) =>
      mergeColumns(
        column,
        queries.map((query) => query.columns[index]!),
      ),
    );
    this.titles = first.titles;
    this.order = orderOfColumns(
      select,
      this.columns,
      queries.map((query) => query.columns),
    );
    this.limits = new Limits(select.limit, env);
    this.needs = [...new Set([...queries.flatMap((query) => query.needs), ...this.limits.needs])];
    this.varies = this.limits.varies || queries.some((query) => query.varies);
  }

  run(parent?: EvalContext, limit = Number.POSITIVE_INFINITY): Relation {
    const { skip, take } = this.limits.read(limit);
    return new Relation(this, take === 0 ? [] : this.read(parent, skip, take));
  }

  private read(parent: EvalContext | undefined, skip: number, take: number): SqlValue[][] {
    const terms = this.order.map((item) => item.term);
    const simple = terms.length === 0 && this.arms.every(({ op }) => op === null || op === "UNION ALL");
    let rows: SqlValue[][] = [];
    /** Whether they are the rows of a set, which come out in the order of their values. */
    let distinct = false;
    for (const { op, query } of this.arms) {
      if (simple && rows.length >= skip + take) break;
      const next = query.run(parent, simple ? skip + take - rows.length : undefined).rows;
      if (op === null || op === "UNION ALL") {
        if (distinct) rows = this.inOrder(rows);
        for (const values of next) rows.push(values);
      } else rows = this.combine(op, rows, next);
      distinct = op !== null && op !== "UNION ALL";
    }
    if (distinct) rows = this.inOrder(rows);
    if (terms.length > 0) {
      const sorter = new Sorter<{ key: SqlValue[]; values: SqlValue[] }>(terms, skip + take);
      for (const values of rows) {
        const key = sortKey(
          this.order.map(({ position }) => values[position]!),
          terms,
        );
        if (sorter.wants(key)) sorter.add({ key, values });
      }
      rows = sorter.sorted().map((item) => item.values);
    }
    return rows.slice(skip, skip + take);
  }

  /** The rows of a set, each once. Of rows that are equal, UNION keeps the last arm's, and the others the first's. */
  private combine(op: CompoundOp, left: readonly SqlValue[][], right: readonly SqlValue[][]): SqlValue[][] {
    const others = this.byKey(right);
    const rows = this.byKey(left);
    if (op === "UNION") for (const [key, values] of others) rows.set(key, values);
    else for (const key of rows.keys()) if (others.has(key) !== (op === "INTERSECT")) rows.delete(key);
    return [...rows.values()];
  }

  private byKey(rows: readonly SqlValue[][]): Map<SqlKey, SqlValue[]> {
    const { columns } = this;
    const collated = columns.some(({ collate }) => collate && collate.toUpperCase() !== "BINARY");
    const found = new Map<SqlKey, SqlValue[]>();
    for (const values of rows) {
      const compared = collated
        ? values.map((value, index) => normalizeForCollation(value, columns[index]!.collate ?? "BINARY"))
        : values;
      const key = sqlRowKey(compared);
      if (!found.has(key)) found.set(key, values);
    }
    return found;
  }

  private inOrder(rows: readonly SqlValue[][]): SqlValue[][] {
    const terms = this.columns.map(({ collate }) => sortTerm({ dir: "ASC", nulls: null }, collate));
    return rows
      .map((values) => ({ values, key: sortKey(values.slice(), terms) }))
      .sort((left, right) => compareSortKeys(left.key, right.key, terms))
      .map((item) => item.values);
  }
}

/** A column of a compound, given those of its SELECTs. */
function mergeColumns(first: CellInfo, arms: readonly CellInfo[]): CellInfo {
  return {
    ...first,
    affinity: sharedAffinity(arms),
    collate: arms.find((arm) => arm.collate)?.collate,
  };
}

/** The affinity of the first SELECT that has one, unless another may have values it is not for. */
function sharedAffinity(arms: readonly CellInfo[]): Affinity | undefined {
  const from = arms.findIndex((arm) => arm.affinity);
  const affinity = arms[from]?.affinity;
  if (!affinity || affinity === "BLOB") return affinity;
  const kind = affinity === "TEXT" ? "number" : "text";
  return arms.some((arm, index) => index !== from && arm.kinds?.[kind]) ? "BLOB" : affinity;
}

/**
 * ORDER BY of a compound, whose terms can only be result columns: by number, by a name that any of its
 * SELECTs gives one, or by the same expression.
 */
export function orderOfColumns(
  select: SelectStmt,
  columns: readonly CellInfo[],
  byArm: readonly (readonly CellInfo[])[] = [columns],
): { position: number; term: SortTerm }[] {
  checkPositions(select.orderBy, columns.length);
  const arms = select.orderBy.length > 0 ? splitCompound(select) : [];
  return select.orderBy.map((item, index) => {
    const collation = item.expr.type === "collate" ? item.expr.collation : null;
    const expr = item.expr.type === "collate" ? item.expr.expr : item.expr;
    let position = (orderPosition(expr) ?? 0) - 1;
    if (position < 0 && expr.type === "column" && expr.table === null) {
      const name = expr.name.toLowerCase();
      for (const arm of byArm) {
        position = arm.findIndex((column) => column.name.toLowerCase() === name);
        if (position >= 0) break;
      }
    }
    if (position < 0) {
      for (const arm of arms) {
        // A star makes the place of what follows it depend on the tables, so only what comes first is found.
        position = arm.select.columns.findIndex((column) => column.type === "expr" && exprEquals(column.expr, expr));
        if (arm.select.columns.slice(0, position).some((column) => column.type === "star")) position = -1;
        if (position >= 0) break;
      }
    }
    if (position < 0)
      throw new SqliteError(`${ordinal(index + 1)} ORDER BY term does not match any column in the result set`, "other");
    return { position, term: sortTerm(item, collation ?? columns[position]!.collate) };
  });
}

/** The number of a result column, when that is what an ORDER BY or GROUP BY term is. */
export function orderPosition(expr: Expr): number | null {
  if (expr.type === "literal" && !expr.forceReal && typeof expr.value === "number" && Number.isInteger(expr.value))
    return expr.value;
  if (expr.type === "collate") return orderPosition(expr.expr);
  if (expr.type === "unary" && (expr.op === "+" || expr.op === "-")) {
    const value = orderPosition(expr.expr);
    return value === null ? null : expr.op === "-" ? -value : value;
  }
  return null;
}

export function checkPositions(terms: readonly { expr: Expr }[], width: number, clause = "ORDER BY"): void {
  for (const [index, term] of terms.entries()) {
    const position = orderPosition(term.expr);
    if (position === null || (position >= 1 && position <= width)) continue;
    throw new SqliteError(
      `${ordinal(index + 1)} ${clause} term out of range - should be between 1 and ${width}`,
      "other",
    );
  }
}

export function ordinal(n: number): string {
  return `${n}${n % 100 >= 11 && n % 100 <= 13 ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th")}`;
}

/** LIMIT and OFFSET. They see no column, not even those of the queries around theirs. */
export class Limits {
  readonly needs: readonly Need[];
  readonly varies: boolean;
  private readonly limit: Expr | null;
  private readonly offset: Expr | null;

  constructor(
    clause: LimitClause | null,
    private readonly env: ExecutionEnv,
  ) {
    if (!clause) {
      this.limit = null;
      this.offset = null;
      this.needs = [];
      this.varies = false;
      return;
    }
    const names = new Names(env, env.createCursor(new RowShape([])));
    this.limit = names.bind(clause.limit);
    this.offset = clause.offset && names.bind(clause.offset);
    this.needs = names.needs;
    this.varies = names.varies;
  }

  /** How many rows are passed over, and how many are taken after them when no more than `most` are asked for. */
  read(most = Number.POSITIVE_INFINITY): { skip: number; take: number } {
    const limit = this.value(this.limit) ?? -1;
    const offset = this.value(this.offset) ?? 0;
    return { skip: Math.max(0, offset), take: limit < 0 ? most : Math.min(limit, most) };
  }

  private value(expr: Expr | null): number | null {
    if (!expr) return null;
    const number = numberOf(evalExpr(expr, this.env.createEvalContext()));
    if (number === null || (typeof number === "number" && !Number.isInteger(number)))
      throw new SqliteError("datatype mismatch", "datatype_mismatch", "SQLITE_MISMATCH");
    return Number(number);
  }
}
