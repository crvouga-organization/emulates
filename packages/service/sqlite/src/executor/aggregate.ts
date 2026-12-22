import type { AggregateExpr, Expr } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import { collationOf, compareValues } from "../expressions/comparison.ts";
import type { EvalContext } from "../expressions/context.ts";
import { evalExpr } from "../expressions/eval.ts";
import { normalizeForCollation } from "../types/collation.ts";
import { type SqlKey, sqlKey } from "../types/key.ts";
import { isTruthySql, type SqlValue } from "../types/value.ts";
import type { ExecutionEnv } from "./env.ts";
import { compareSortKeys, type SortTerm, sortKey, sortTerm } from "./order.ts";

/** What an aggregate function makes of the rows that it is given one by one. */
export interface Gathering {
  /** `input` is from {@link Aggregate.input}. Returns true when bare columns should now come from its row. */
  add(input: SqlValue[]): boolean;
  /** Of all rows so far. More may be added after it was asked for. */
  value(): SqlValue;
}

/** A call of an aggregate function in a query. */
export class Aggregate {
  /** It is min() or max(), which find one of their inputs, and so a row for the columns beside them. */
  readonly extreme: "min" | "max" | null;
  /** It is count(*) of every row. */
  readonly countsRows: boolean;
  /** Of min() and max(), the order in which the first row with an argument that is not NULL has its value. */
  readonly order: { expr: Expr; term: SortTerm } | null;
  /** By argument, the collation that it is compared by. */
  private readonly collations: readonly (string | null)[];
  private readonly terms: readonly SortTerm[];
  private readonly arity: number;

  constructor(
    readonly expr: AggregateExpr,
    private readonly env: ExecutionEnv,
    ctx: EvalContext,
  ) {
    const { distinct, filter, orderBy } = expr;
    const name = expr.name.toLowerCase();
    const args = expr.args === "*" ? [] : expr.args;
    this.arity = args.length;
    if (distinct && args.length !== 1)
      throw new SqliteError("DISTINCT aggregates must have exactly one argument", "other");
    if (name === "count" && args.length > 1)
      throw new SqliteError(`wrong number of arguments to function ${expr.name}()`, "other");
    this.extreme = (name === "min" || name === "max") && args.length === 1 ? name : null;
    this.countsRows = name === "count" && args.length === 0 && !filter;
    this.collations = args.map((arg) => collationOf(arg, ctx));
    this.order =
      this.extreme && !filter
        ? {
            expr: args[0]!,
            term: sortTerm({ dir: this.extreme === "max" ? "DESC" : "ASC", nulls: null }, this.collations[0]),
          }
        : null;
    this.terms = orderBy.map((item) => sortTerm(item, collationOf(item.expr, ctx)));
  }

  /** What the row of the context is for the function: its arguments, and what they are sorted by. null for a row it skips. */
  input(ctx: EvalContext): SqlValue[] | null {
    const { args, filter, orderBy } = this.expr;
    if (filter && isTruthySql(evalExpr(filter, ctx)) !== true) return null;
    const input: SqlValue[] = [];
    if (args !== "*") for (const arg of args) input.push(evalExpr(arg, ctx));
    for (const { expr } of orderBy) input.push(evalExpr(expr, ctx));
    return input;
  }

  start(): Gathering {
    const { extreme } = this;
    const [collation = null] = this.collations;
    if (extreme) return new Extreme(extreme === "max" ? 1 : -1, collation ?? undefined);
    let gathering = this.accumulate();
    if (this.expr.distinct) gathering = new Distinct(gathering, collation);
    return this.terms.length > 0 ? new Ordered(gathering, this.arity, this.terms) : gathering;
  }

  private accumulate(): Gathering {
    const accumulator = this.env.functions.createAggregate(this.expr.name);
    if (!accumulator) throw new SqliteError(`no such aggregate function: ${this.expr.name}`, "other");
    return {
      add(input) {
        accumulator.step(input);
        return false;
      },
      value: () => accumulator.finalize(),
    };
  }
}

class Extreme implements Gathering {
  private best: SqlValue = null;
  private readonly how: { left: null; right: null; collation?: string };

  constructor(
    private readonly direction: 1 | -1,
    collation: string | undefined,
  ) {
    this.how = { left: null, right: null, collation };
  }

  add([value = null]: SqlValue[]): boolean {
    // While there are only NULLs, the last of their rows is as good as any.
    if (value === null) return this.best === null;
    if (this.best !== null && compareValues(value, this.best, this.how)! * this.direction <= 0) return false;
    this.best = value;
    return true;
  }

  value(): SqlValue {
    return this.best;
  }
}

class Distinct implements Gathering {
  private readonly seen = new Set<SqlKey>();

  constructor(
    private readonly gathering: Gathering,
    private readonly collation: string | null,
  ) {}

  add(input: SqlValue[]): boolean {
    const [value = null] = input;
    const key = sqlKey(this.collation ? normalizeForCollation(value, this.collation) : value);
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    return this.gathering.add(input);
  }

  value(): SqlValue {
    return this.gathering.value();
  }
}

/** Gives another gathering its rows in the order that the call asks for. */
class Ordered implements Gathering {
  private readonly waiting: { key: SqlValue[]; args: SqlValue[] }[] = [];

  constructor(
    private readonly gathering: Gathering,
    private readonly arity: number,
    private readonly terms: readonly SortTerm[],
  ) {}

  add(input: SqlValue[]): boolean {
    this.waiting.push({ args: input.slice(0, this.arity), key: sortKey(input.slice(this.arity), this.terms) });
    return false;
  }

  value(): SqlValue {
    const rows = this.waiting.splice(0).sort((left, right) => compareSortKeys(left.key, right.key, this.terms));
    for (const { args } of rows) this.gathering.add(args);
    return this.gathering.value();
  }
}
