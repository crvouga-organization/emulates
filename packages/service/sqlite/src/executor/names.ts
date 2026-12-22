import type {
  AggregateExpr,
  BinaryOp,
  ColumnRefExpr,
  Expr,
  FunctionExpr,
  InExpr,
  SelectStmt,
  WindowExpr,
  WindowSpec,
} from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import { describeColumn, rememberColumns } from "../expressions/comparison.ts";
import type { ColumnTraits } from "../expressions/context.ts";
import { exprEquals } from "../expressions/equals.ts";
import { eachChild, findExpr, mapChildren, someExpr } from "../expressions/walk.ts";
import { ftsAuxFunctions } from "../functions/extensions.ts";
import { AMBIGUOUS, NO_CELL, type Place, type RowShape } from "../storage/row-shape.ts";
import { ambiguousColumn, type Described, type ExecutionEnv, type Need, noSuchColumn, type RowContext } from "./env.ts";
import { JoinedShape } from "./rows.ts";
import { checkWindow, isWindowFunction } from "./window.ts";

/** The hidden column `rank` of a full-text table, as {@link Names} binds it. */
export const isRank = (expr: Expr): expr is FunctionExpr =>
  expr.type === "function" && expr.ofRow === true && expr.name === "rank";

/** What an expression may use besides the columns of FROM, which depends on the clause it is in. */
export interface Clause {
  /** The result columns by their alias, for names that no column has. */
  aliases?: ReadonlyMap<string, Expr>;
  /** Collects the aggregate functions. Absent where there may be none. */
  aggregates?: AggregateExpr[];
  /** Collects the window functions. Absent where there may be none. */
  windows?: WindowExpr[];
}

const COMPARISONS: ReadonlySet<BinaryOp> = new Set([
  "=",
  "==",
  "!=",
  "<>",
  "<",
  "<=",
  ">",
  ">=",
  "IS",
  "IS NOT",
  "IS DISTINCT FROM",
  "IS NOT DISTINCT FROM",
]);

/** Functions that the evaluator runs itself, so that no registry has them. */
const BUILT_IN = new Set(["raise", "iif", "if"]);
/** Functions that give another value each time. */
const VOLATILE = new Set(["random", "randomblob"]);

export const isAggregate = (expr: Expr): expr is AggregateExpr => expr.type === "aggregate";
export const isWindow = (expr: Expr): expr is WindowExpr => expr.type === "window";

const NONE: ReadonlySet<number> = new Set();
const ONLY: ReadonlySet<number> = new Set([0]);

/** Whether an expression gives the same value again for the same row. */
export const isRepeatable = (expr: Expr): boolean =>
  !someExpr(expr, (item) => item.type === "function" && VOLATILE.has(item.name.toLowerCase()));

/** Finds what the names in a query mean, once, so that reading a row looks up none. */
export class Names {
  readonly shape: RowShape;
  /** What the query takes from around it. */
  readonly needs: Need[] = [];
  /** The positions that it reads a value from. */
  readonly used = new Set<number>();
  /** It calls a function that gives another value each time. */
  varies = false;

  constructor(
    private readonly env: ExecutionEnv,
    readonly ctx: RowContext,
    private readonly namedWindows: SelectStmt["windows"] = [],
  ) {
    this.shape = ctx.shape!;
  }

  /** `expr` with the position of each column in it. Throws for a name that nothing has. */
  bind(expr: Expr, clause: Clause = {}): Expr {
    if (expr.type === "column") return this.column(expr, clause);
    if (expr.type === "literal" || expr.type === "parameter" || expr.type === "null") return expr;
    const bind = (child: Expr): Expr => this.bind(child, clause);
    switch (expr.type) {
      case "row":
        throw new SqliteError("row value misused", "misuse");
      case "subquery":
        this.expectWidth(expr.select, 1);
        return this.operand(expr, clause);
      case "exists":
        this.describe(expr.select);
        return expr;
      case "in":
        return this.membership(expr, clause);
      case "binary": {
        if (!COMPARISONS.has(expr.op)) return mapChildren(expr, bind);
        const left = this.operand(expr.left, clause);
        const right = this.operand(expr.right, clause);
        if (this.widthOf(left) !== this.widthOf(right)) throw new SqliteError("row value misused", "misuse");
        // FTS5 takes `f = 'words'` for `f MATCH 'words'`.
        if (expr.op === "=" || expr.op === "==") {
          if (this.isSearched(left)) return { ...expr, op: "MATCH", left, right };
          if (this.isSearched(right)) return { ...expr, op: "MATCH", left: right, right: left };
        }
        return { ...expr, left, right };
      }
      case "between": {
        const { not, expr: value, lower, upper } = expr;
        if (value.type !== "row") return mapChildren(expr, bind);
        const inside: Expr = {
          type: "binary",
          op: "AND",
          left: { type: "binary", op: ">=", left: value, right: lower },
          right: { type: "binary", op: "<=", left: value, right: upper },
        };
        return bind(not ? { type: "unary", op: "NOT", expr: inside } : inside);
      }
      case "function":
        return this.call(expr, clause);
      case "aggregate":
        return this.aggregate(expr, clause);
      case "window":
        return this.window(expr, clause);
      default:
        return mapChildren(expr, bind);
    }
  }

  /** The inputs of FROM that a bound expression reads, itself or in a subquery. */
  inputsOf(expr: Expr): ReadonlySet<number> {
    if (expr.type === "literal" || expr.type === "parameter") return NONE;
    if (expr.type === "column" && expr.position !== undefined && !(this.shape instanceof JoinedShape)) return ONLY;
    const inputs = new Set<number>();
    const name = (column: ColumnRefExpr): void => {
      const position = column.position ?? this.shape.position(column.table, column.name);
      if (position < 0) return;
      for (let place: Place | undefined = this.shape.placeAt(position); place; place = place.otherwise)
        inputs.add(place.source);
    };
    const visit = (item: Expr): void => {
      if (item.type === "column") name(item);
      const select =
        item.type === "subquery" || item.type === "exists"
          ? item.select
          : item.type === "in" && !Array.isArray(item.values)
            ? item.values
            : null;
      if (select)
        for (const need of this.env.selects.describe(select, this.env, this.ctx).needs)
          if (need.type === "column") name(need);
      eachChild(item, visit);
    };
    visit(expr);
    return inputs;
  }

  /** The column at a position of the rows. */
  columnAt(position: number): Expr {
    this.used.add(position);
    return this.shape.columnAt(position);
  }

  private column(expr: ColumnRefExpr, { aliases, aggregates, windows }: Clause): Expr {
    const { table, name } = expr;
    const position = this.shape.position(table, name);
    if (position >= 0) {
      const { rankOf } = this.shape.cells[position]!;
      if (rankOf !== undefined) return this.rank(table, rankOf);
      this.used.add(position);
      return { ...expr, position };
    }
    if (position === AMBIGUOUS) throw ambiguousColumn(expr);
    const key = name.toLowerCase();
    const alias = table === null ? aliases?.get(key) : undefined;
    if (alias) {
      if (!windows && findExpr(alias, isWindow))
        throw new SqliteError(`misuse of aliased window function ${name}`, "misuse");
      const aggregate = aggregates ? undefined : findExpr(alias, isAggregate);
      if (aggregate) throw new SqliteError(`misuse of aggregate: ${aggregate.name}()`, "misuse");
      return alias;
    }
    if (table === null && (key === "true" || key === "false"))
      return { type: "literal", value: key === "true" ? 1 : 0 };
    const around = this.ctx.parent && describeColumn(this.ctx.parent, expr);
    if (!around) throw noSuchColumn(expr);
    if (around.rankOf !== undefined) return this.rank(table, around.rankOf);
    // It stands for a row, and its value does not tell which.
    if (around.fullText) this.varies = true;
    this.needs.push(expr);
    return expr;
  }

  /** The hidden column `rank` of a full-text table, given the name of the one that stands for the table. */
  private rank(table: string | null, name: string): Expr {
    const args = [this.column({ type: "column", table, name }, {})];
    return { type: "function", name: "rank", args, distinct: false, orderBy: [], filter: null, ofRow: true };
  }

  /** One side of a comparison or an assignment, which may be several values side by side. */
  operand(expr: Expr, clause: Clause = {}): Expr {
    if (expr.type === "row") return { ...expr, values: expr.values.map((value) => this.bind(value, clause)) };
    if (expr.type !== "subquery") return this.bind(expr, clause);
    rememberColumns(expr, this.describe(expr.select).columns, this.ctx);
    return expr;
  }

  /** How many values an operand is. */
  widthOf(operand: Expr): number {
    if (operand.type === "row") return operand.values.length;
    return operand.type === "subquery" ? this.describe(operand.select).columns.length : 1;
  }

  private membership(expr: InExpr, clause: Clause): Expr {
    const { values } = expr;
    const needle = this.operand(expr.expr, clause);
    if (this.isSearched(needle))
      throw new SqliteError("a full-text table can only be searched with MATCH or =", "unsupported");
    const width = this.widthOf(needle);
    if (!Array.isArray(values)) {
      this.expectWidth(values, width);
      return { ...expr, expr: needle };
    }
    const items = values.map((value) => this.operand(value, clause));
    if (items.some((item) => this.widthOf(item) !== width)) throw new SqliteError("row value misused", "misuse");
    return { ...expr, expr: needle, values: items };
  }

  private expectWidth(select: SelectStmt, width: number): void {
    const { length } = this.describe(select).columns;
    if (length !== width) throw new SqliteError(`sub-select returns ${length} columns - expected ${width}`, "other");
  }

  /** Look at a SELECT inside the query. What it needs and FROM does not have, the query needs too. */
  private describe(select: SelectStmt): Described {
    const described = this.env.selects.describe(select, this.env, this.ctx);
    if (described.varies && described.needs.length > 0) this.varies = true;
    for (const need of described.needs) {
      const position = need.type === "column" ? this.shape.position(need.table, need.name) : NO_CELL;
      if (need.type === "column" && position === AMBIGUOUS) throw ambiguousColumn(need);
      if (position >= 0) this.used.add(position);
      else if (!this.needs.includes(need)) this.needs.push(need);
    }
    return described;
  }

  private call(expr: FunctionExpr, clause: Clause): Expr {
    const name = expr.name.toLowerCase();
    if (isWindowFunction(name)) throw new SqliteError(`misuse of window function ${expr.name}()`, "misuse");
    if (!BUILT_IN.has(name) && !this.isScalar(name)) throw new SqliteError(`no such function: ${expr.name}`, "other");
    if (expr.filter) throw new SqliteError(`FILTER may not be used with non-aggregate ${expr.name}()`, "other");
    if (VOLATILE.has(name)) this.varies = true;
    const [first, ...others] = expr.args === "*" ? [] : expr.args;
    // The first argument of RAISE() is a word, not a column.
    if (name === "raise" && first) return { ...expr, args: [first, ...others.map((arg) => this.bind(arg, clause))] };
    const bound = mapChildren(expr, (child) => this.bind(child, clause)) as FunctionExpr;
    return name in ftsAuxFunctions && this.fullTextOf(bound.args[0]) ? { ...bound, ofRow: true } : bound;
  }

  /** The module of the full-text table that an expression stands for. */
  private fullTextOf(expr: Expr | string | undefined): ColumnTraits["fullText"] {
    return typeof expr === "object" && expr.type === "column" ? describeColumn(this.ctx, expr)?.fullText : undefined;
  }

  /** Whether an expression is a hidden column of FTS5, which is not compared but tells what to look for. */
  private isSearched(expr: Expr): boolean {
    return isRank(expr) || this.fullTextOf(expr) === "fts5";
  }

  private isScalar(name: string): boolean {
    return this.env.functions.lookupScalar(name) !== undefined;
  }

  private aggregate(expr: AggregateExpr, { aliases, aggregates }: Clause): Expr {
    if (!aggregates) throw new SqliteError(`misuse of aggregate function ${expr.name}()`, "misuse");
    const bound = mapChildren(expr, (child) => this.bind(child, { aliases })) as AggregateExpr;
    return addTo(aggregates, bound);
  }

  private window(expr: WindowExpr, { aliases, aggregates, windows }: Clause): Expr {
    if (!windows) throw new SqliteError(`misuse of window function ${expr.func.name}()`, "misuse");
    const whole = { ...expr, window: this.resolveWindow(expr.window) };
    checkWindow(whole, (name) => this.isScalar(name));
    return addTo(windows, mapChildren(whole, (child) => this.bind(child, { aliases, aggregates })) as WindowExpr);
  }

  /** `spec` with what it takes from the named window that it starts from. */
  private resolveWindow(spec: WindowSpec, seen: ReadonlySet<string> = new Set()): WindowSpec {
    if (!spec.ref) return spec;
    const key = spec.ref.toLowerCase();
    const named = this.namedWindows.find((item) => item.name.toLowerCase() === key);
    if (!named || seen.has(key)) throw new SqliteError(`no such window: ${spec.ref}`, "other");
    const base = this.resolveWindow(named.spec, new Set([...seen, key]));
    const ordered = spec.orderBy.length > 0;
    const overridden =
      spec.partitionBy.length > 0
        ? "PARTITION clause"
        : ordered && base.orderBy.length > 0
          ? "ORDER BY clause"
          : base.frame && (ordered || spec.frame)
            ? "frame specification"
            : null;
    if (overridden) throw new SqliteError(`cannot override ${overridden} of window: ${spec.ref}`, "other");
    return {
      partitionBy: base.partitionBy,
      orderBy: ordered ? spec.orderBy : base.orderBy,
      frame: spec.frame ?? base.frame,
      ref: null,
    };
  }
}

/** Add an expression, unless the query already works out the same one. */
function addTo<T extends Expr>(known: T[], expr: T): T {
  const same = known.find((item) => exprEquals(item, expr));
  if (!same) known.push(expr);
  return same ?? expr;
}
