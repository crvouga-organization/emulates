import type { AggregateExpr, Expr, FunctionExpr, SelectStmt, WindowExpr, WithClause } from "../ast/nodes.ts";
import { outOfContext, SqliteError } from "../errors/index.ts";
import { collationOf, traitsOf } from "../expressions/comparison.ts";
import type { EvalContext } from "../expressions/context.ts";
import { exprEquals } from "../expressions/equals.ts";
import { evalExpr } from "../expressions/eval.ts";
import { findExpr, mapChildren } from "../expressions/walk.ts";
import type { CellInfo, RowShape } from "../storage/row-shape.ts";
import { isTruthySql, type SqlValue } from "../types/value.ts";
import { Aggregate } from "./aggregate.ts";
import { namesOf, type Output, outputsOf, titlesOf } from "./columns.ts";
import { CompoundQuery, checkPositions, Limits, orderPosition } from "./compound.ts";
import { declareCtes, needsAround, withinCtes } from "./cte.ts";
import type { ExecutionEnv, Need, Query, SelectRunner } from "./env.ts";
import { Grouping, type Item } from "./grouping.ts";
import { From, type Join } from "./join.ts";
import { type Clause, isAggregate, isRank, isWindow, Names } from "./names.ts";
import { sortTerm } from "./order.ts";
import { Relation } from "./relation.ts";
import { type ResultSet, valuesToResult } from "./result.ts";
import { Cursor, type Projection, Results, type Sort } from "./results.ts";
import { Windows } from "./window.ts";

/** Runs a SELECT as a statement. */
export function executeSelect(stmt: SelectStmt, env: ExecutionEnv): ResultSet {
  env.selects = selects;
  const query = prepared(stmt, env);
  const { rows } = env.reading(() => query.run(undefined, env.maxRows));
  return valuesToResult([...query.titles], rows, 0, env.state.lastInsertRowid, {
    named: env.includeNamedRows,
    keepValues: true,
  });
}

/** How any statement runs the SELECTs inside it. */
export const selects: SelectRunner = {
  describe: prepared,
  run(stmt, env, parent, limit = Number.POSITIVE_INFINITY) {
    const query = prepared(stmt, env, parent);
    const known =
      query.needs.length === 0 ? (env.firstRows ?? env.knownRows) : query.varies ? undefined : env.knownRows;
    if (!known) return query.run(parent, limit);
    const around = parent ?? env.createEvalContext();
    const needs = query.needs.map((need) =>
      need.type === "cte" ? env.ctes.get(need.name)!.version : evalExpr(need, around),
    );
    const last = known.get(stmt);
    if (last && last.limit >= limit && needs.every((value, index) => Object.is(value, last.needs[index])))
      return last.rows;
    const rows = query.run(parent, limit);
    known.set(stmt, { rows, needs, limit: rows.rows.length < limit ? Number.POSITIVE_INFINITY : limit });
    return rows;
  },
};

/** The query that a SELECT is. It stays the same for all rows of the queries around it, and all runs of the statement. */
function prepared(stmt: SelectStmt, env: ExecutionEnv, parent?: EvalContext): Query {
  return env.plan(stmt, () => {
    if (stmt.with) return new QueryWithTables(stmt.with, { ...stmt, with: null }, env, parent);
    if (stmt.compound) return new CompoundQuery(stmt, env, (select) => prepared(select, env, parent));
    return new SimpleQuery(stmt, env, parent);
  });
}

/** A SELECT with a WITH clause. */
class QueryWithTables implements Query {
  readonly needs: readonly Need[];
  readonly varies: boolean;
  private readonly query: Query;

  constructor(
    private readonly clause: WithClause,
    body: SelectStmt,
    private readonly env: ExecutionEnv,
    parent: EvalContext | undefined,
  ) {
    const scope = declareCtes(clause, env, parent);
    this.query = withinCtes(env, scope, () => prepared(body, env, parent));
    this.needs = needsAround(clause, scope, this.query.needs);
    this.varies = this.query.varies;
  }

  get columns(): readonly CellInfo[] {
    return this.query.columns;
  }

  get titles(): readonly string[] {
    return this.query.titles;
  }

  run(parent?: EvalContext, limit?: number): Relation {
    const scope = declareCtes(this.clause, this.env, parent);
    return withinCtes(this.env, scope, () => this.query.run(parent, limit));
  }
}

const NULL: Expr = { type: "null" };

/** A function that is of use only while the row of a full-text table is read, which `rank` is not. */
const needsRow = (expr: Expr): expr is FunctionExpr => expr.type === "function" && expr.ofRow === true && !isRank(expr);

const withoutAggregates = (expr: Expr): Expr => (isAggregate(expr) ? NULL : mapChildren(expr, withoutAggregates));

/** A SELECT that is neither a compound nor has a WITH clause. */
class SimpleQuery implements Query {
  readonly needs: readonly Need[];
  readonly varies: boolean;
  private known: { columns?: readonly CellInfo[]; titles?: readonly string[] } = {};
  private readonly outputs: readonly Output[];
  private readonly names: Names;
  private readonly shape: RowShape;
  private readonly join: Join;
  private readonly grouping: Grouping | null;
  private readonly having: Expr | null;
  private readonly windows: Windows | null;
  private readonly projection: Projection;
  private readonly limits: Limits;
  private readonly slots: ReadonlyMap<Expr, number>;

  constructor(
    stmt: SelectStmt,
    private readonly env: ExecutionEnv,
    parent: EvalContext | undefined,
  ) {
    const from = new From(stmt.from ? [stmt.from] : [], env, parent);
    const names = new Names(env, env.createCursor(from.shape, parent), stmt.windows);
    const { ctx } = names;
    this.shape = from.shape;

    const aggregates: AggregateExpr[] = [];
    const windows: WindowExpr[] = [];
    const outputs = outputsOf(stmt.columns, names, { aggregates, windows });
    this.outputs = outputs;
    this.names = names;
    const exprs = outputs.map((output) => output.expr);
    const aliases = new Map<string, Expr>();
    for (const { alias, expr } of outputs) {
      const key = alias?.toLowerCase();
      if (key !== undefined && !aliases.has(key)) aliases.set(key, expr);
    }
    const by = groupsOf(stmt, names, exprs, aliases);
    const grouped = by.length > 0 || aggregates.length > 0;
    const misused: AggregateExpr[] = [];
    const sorts = sortsOf(stmt, names, outputs, { aliases, aggregates: grouped ? aggregates : misused, windows });
    if (misused[0]) throw new SqliteError(`misuse of aggregate: ${misused[0].name}()`, "misuse");
    if (stmt.having && !grouped) throw new SqliteError("HAVING clause on a non-aggregate query", "other");
    this.having = stmt.having && names.bind(stmt.having, { aliases, aggregates });
    const where = stmt.where ? [names.bind(stmt.where, { aliases })] : [];

    const read = [...exprs, ...sorts.map((sort) => sort.expr), ...(this.having ? [this.having] : [])];
    if (grouped || windows.length > 0)
      for (const expr of read) {
        const call = findExpr(expr, needsRow);
        if (call) throw outOfContext(call.name);
      }
    this.grouping = null;
    if (grouped) {
      const bare = read.some((expr) => names.inputsOf(withoutAggregates(expr)).size > 0);
      this.grouping = new Grouping(
        by,
        aggregates.map((expr) => new Aggregate(expr, env, ctx)),
        bare,
        ctx,
      );
      for (const { expr } of this.grouping.wanted)
        where.push({ type: "binary", op: "IS NOT", left: expr, right: NULL });
    }
    this.windows = windows.length > 0 ? new Windows(windows, aggregates.length, env, names) : null;
    this.slots = new Map([...aggregates, ...windows].map((expr, slot) => [expr, slot]));
    this.limits = new Limits(stmt.limit, env);
    // From here on the names must be known, as what a query uses decides how its sources are read.
    this.join = from.plan(names, where, { aliases }, this.grouping ? this.grouping.wanted : this.windows ? [] : sorts);

    this.varies = names.varies || from.varies || this.limits.varies;
    const needs = [...from.needs, ...names.needs, ...this.limits.needs];
    this.needs = needs.length > 1 ? [...new Set(needs)] : needs;
    this.projection = {
      outputs: exprs,
      sorts,
      distinct: stmt.distinct ? exprs.map((expr) => collationOf(expr, ctx)) : null,
      eager: stmt.distinct || names.varies,
    };
  }

  // Only a query around this one asks for its columns, and only the statement for its titles.
  get columns(): readonly CellInfo[] {
    const { known, outputs } = this;
    known.columns ??= namesOf(outputs, this.shape).map((name, index) => ({
      table: null,
      name,
      ...traitsOf(outputs[index]!.expr, this.names.ctx),
    }));
    return known.columns;
  }

  get titles(): readonly string[] {
    this.known.titles ??= titlesOf(this.outputs, this.shape);
    return this.known.titles;
  }

  run(parent?: EvalContext, limit?: number): Relation {
    const { skip, take } = this.limits.read(limit);
    return new Relation(this, take === 0 ? [] : this.read(parent, skip, take));
  }

  private read(parent: EvalContext | undefined, skip: number, take: number): SqlValue[][] {
    const { grouping, having, windows } = this;
    const projection = this.projection;
    const cursor = new Cursor(this.env.createCursor(this.shape, parent), this.slots);
    const { ctx } = cursor;
    const direct = !grouping && !windows;
    const first = direct && !projection.distinct ? skip + take : grouping?.wanted.length ? 1 : undefined;
    const reading = this.join.read(ctx, parent, first);
    const results = new Results(projection, cursor, skip, take, direct && reading.ordered);
    if (direct) {
      reading.each(() => results.add());
      return results.finish();
    }
    let items: Item[] = [];
    if (grouping) items = grouping.read(reading, ctx);
    else
      reading.each(() => {
        items.push({ row: ctx.row?.keep() ?? null, computed: [] });
        return false;
      });
    if (having)
      items = items.filter((item) => {
        cursor.show(item);
        return isTruthySql(evalExpr(having, ctx)) === true;
      });
    if (windows) items = windows.apply(items, ctx, (item) => cursor.show(item));
    for (const item of items) {
      cursor.show(item);
      if (results.add()) break;
    }
    return results.finish();
  }
}

/** What GROUP BY groups by. A number stands for a result column, and so does an alias that no column has for its name. */
function groupsOf(stmt: SelectStmt, names: Names, outputs: readonly Expr[], aliases: Clause["aliases"]): Expr[] {
  if (stmt.groupBy.length === 0) return [];
  checkPositions(
    stmt.groupBy.map((expr) => ({ expr })),
    outputs.length,
    "GROUP BY",
  );
  return stmt.groupBy.map((expr) => {
    const position = orderPosition(expr);
    const aggregates: AggregateExpr[] = [];
    const bound = position === null ? names.bind(expr, { aliases, aggregates }) : outputs[position - 1]!;
    if (aggregates.length > 0 || findExpr(bound, isAggregate))
      throw new SqliteError("aggregate functions are not allowed in the GROUP BY clause", "other");
    const window = findExpr(bound, isWindow);
    if (window) throw new SqliteError(`misuse of window function ${window.func.name}()`, "misuse");
    return bound;
  });
}

/** What ORDER BY sorts by. A number or a name stands for a result column, whatever columns FROM has. */
function sortsOf(stmt: SelectStmt, names: Names, columns: readonly Output[], clause: Clause): Sort[] {
  if (stmt.orderBy.length === 0) return [];
  checkPositions(stmt.orderBy, columns.length);
  const outputs = columns.map((column) => column.expr);
  const known = new Map<string, Expr>();
  for (const { alias, written, expr } of columns) {
    // What a star lists goes by the name it has there.
    const name = (alias ?? (written === null && expr.type === "column" ? expr.name : null))?.toLowerCase();
    if (name !== undefined && !known.has(name)) known.set(name, expr);
  }
  return stmt.orderBy.map((item) => {
    let output = -1;
    const find = (expr: Expr): Expr => {
      if (expr.type === "collate") return { ...expr, expr: find(expr.expr) };
      const position = orderPosition(expr);
      const named = expr.type === "column" && expr.table === null ? known.get(expr.name.toLowerCase()) : undefined;
      const bound = position !== null ? outputs[position - 1]! : (named ?? names.bind(expr, clause));
      output = outputs.findIndex((other) => other === bound || exprEquals(other, bound));
      return output < 0 ? bound : outputs[output]!;
    };
    const expr = find(item.expr);
    return { expr, output, term: sortTerm(item, collationOf(expr, names.ctx)) };
  });
}
