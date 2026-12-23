import { pgError } from "../errors/error.ts";
import type { EngineCtx } from "../expressions/context.ts";
import { SQLJSON_INTERNAL } from "../parser/sqljson.ts";
import type { Datum, TypedValue, TypeId } from "../types/value.ts";
import { normalizeTypeName, type TypeMod, tv } from "../types/value.ts";
import type { ExecutionTrace } from "./execution-trace.ts";
import type { StatementCache } from "./subquery-plan.ts";

/** A column of an intermediate or final result relation. */
export interface RelColumn {
  collation?: string;
  name: string;
  type: TypeId;
  /** type modifier (`varchar(32)`, `numeric(10,2)`) of a column read straight from a table or cast to a typed name */
  mod?: TypeMod | null;
  /** range-variable (table alias) the column belongs to; null for computed columns */
  table: string | null;
  /** hidden columns (e.g. ORDER BY helpers) are excluded from final output */
  hidden?: boolean;
  system?: boolean;
  /** the only column of a function in FROM that returns a base type: a whole-row reference to the range variable is this value */
  scalarFunction?: boolean;
}

export interface Relation {
  columns: RelColumn[];
  rows: Datum[][];
}

export function emptyRelation(): Relation {
  return { columns: [], rows: [] };
}

/** Where column references lead among the columns of a relation; -1 when to none of them. */
const places = new WeakMap<readonly RelColumn[], Map<string[], number>>();
const PLACES_KEPT = 1024;

/** The place of the column that `parts` names, or -1. */
function placeOf(columns: readonly RelColumn[], parts: string[]): number {
  const name = parts[parts.length - 1]!;
  const table = parts.length > 1 ? parts[parts.length - 2]! : null;
  let place = -1;
  for (let i = 0; i < columns.length; i++) {
    const c = columns[i]!;
    // qualified lookups see hidden columns (per-side copies of USING columns)
    if (c.name !== name || (table === null ? c.hidden && !c.system : c.table !== table)) continue;
    if (place !== -1) throw pgError("ambiguous_column", `column reference "${name}" is ambiguous`);
    place = i;
  }
  return place;
}

/**
 * Row-level name resolution scope. Chains to an outer scope for correlated
 * subqueries and LATERAL.
 */
export class RowScope {
  #places: Map<string[], number> | null = null;
  /**
   * The aggregate values of the group this scope represents, keyed by call node: a subquery reads
   * the aggregates that belong to this query level (PostgreSQL's agglevelsup) from here.
   */
  aggs: ReadonlyMap<object, TypedValue> | null = null;
  /** The places in `columns` that GROUP BY fixes, when this scope represents a group. */
  grouped: ReadonlySet<number> | null = null;

  constructor(
    readonly columns: RelColumn[],
    public row: Datum[],
    readonly parent: RowScope | null = null,
    /** range variables visible as whole-row references */
    readonly rangeVars: Set<string> = new Set(),
  ) {}

  /** Resolve a (possibly qualified) column reference. undefined = not found. */
  lookup(parts: string[]): TypedValue | undefined {
    const place = this.#placeOf(parts);
    if (place !== -1) {
      const { type, collation } = this.columns[place]!;
      return { t: type, v: this.row[place] ?? null, collation };
    }
    // whole-row reference to a range variable
    if (parts.length === 1 && this.rangeVars.has(parts[0]!)) return this.wholeRow(parts[0]!);
    return this.parent?.lookup(parts);
  }

  /** The place of a column in this query level, -1 when it has none by that name. */
  #placeOf(parts: string[]): number {
    if (this.#places === null) {
      this.#places = places.get(this.columns) ?? new Map();
      if (this.#places.size === 0) places.set(this.columns, this.#places);
    }
    let place = this.#places.get(parts);
    if (place === undefined) {
      place = placeOf(this.columns, parts);
      if (this.#places.size >= PLACES_KEPT) this.#places.clear();
      this.#places.set(parts, place);
    }
    return place;
  }

  /**
   * Refuse a column that a grouped query reads outside its GROUP BY. One of this level is refused: the
   * caller has matched the grouped ones. One of an enclosing level is a constant here (#1351), unless
   * that level is itself grouped by something else.
   */
  checkGrouping(parts: string[]): void {
    const own = this.#label(parts);
    if (own !== null) {
      throw pgError(
        "grouping_error",
        `column "${own}" must appear in the GROUP BY clause or be used in an aggregate function`,
        "42803",
      );
    }
    this.parent?.checkOuterGrouping(parts);
  }

  /** {@link checkGrouping} for the subqueries of the query this scope belongs to. */
  checkOuterGrouping(parts: string[]): void {
    const own = this.#label(parts);
    if (own === null) {
      this.parent?.checkOuterGrouping(parts);
      return;
    }
    const { grouped } = this;
    if (grouped === null) return;
    const place = this.#placeOf(parts);
    const fixed =
      place === -1
        ? this.columns.every((c, i) => c.table !== parts[0] || c.system || grouped.has(i))
        : grouped.has(place);
    if (!fixed) {
      throw pgError("grouping_error", `subquery uses ungrouped column "${own}" from outer query`, "42803");
    }
  }

  /** What PostgreSQL calls a column or whole row of this query level in a grouping error, null when it has none. */
  #label(parts: string[]): string | null {
    const place = this.#placeOf(parts);
    if (place !== -1) {
      const { table, name } = this.columns[place]!;
      return table ? `${table}.${name}` : name;
    }
    return parts.length === 1 && this.rangeVars.has(parts[0]!) ? `${parts[0]}.*` : null;
  }

  /** The same scope for a row of NULLs. */
  nulls(): RowScope {
    const scope = new RowScope(
      this.columns,
      this.columns.map(() => null),
      this.parent,
      this.rangeVars,
    );
    scope.aggs = this.aggs;
    scope.grouped = this.grouped;
    return scope;
  }

  /** Build a record value from all columns belonging to a range variable. */
  wholeRow(rangeVar: string): TypedValue | undefined {
    const types: TypeId[] = [];
    const values: Datum[] = [];
    const names: string[] = [];
    // include hidden columns: per-side USING copies are real columns of the range var
    for (let i = 0; i < this.columns.length; i++) {
      const c = this.columns[i]!;
      if (c.table === rangeVar && !c.system) {
        types.push(c.type);
        values.push(this.row[i] ?? null);
        names.push(c.name);
      }
    }
    if (types.length === 0) return undefined;
    const only = this.columns.find((c) => c.table === rangeVar && !c.system);
    if (types.length === 1 && only?.scalarFunction) return tv(types[0]!, values[0] ?? null);
    return tv("record", { kind: "pgrecord", types, values, names });
  }

  hasRangeVar(name: string): boolean {
    if (this.rangeVars.has(name)) return true;
    return this.parent?.hasRangeVar(name) ?? false;
  }

  /** The value an enclosing query level computed for an aggregate call that belongs to it. */
  lookupAgg(call: object): TypedValue | undefined {
    return this.aggs?.get(call) ?? this.parent?.lookupAgg(call);
  }
}

/** Environment threaded through statement execution. */
export interface ExecEnv {
  executionTrace?: ExecutionTrace;
  ctx: EngineCtx;
  params: TypedValue[] | null;
  /** CTE results by name (WITH clause); shadowed inner-to-outer */
  ctes: Map<string, Relation>;
  outer: RowScope | null;
  /**
   * CREATE/REFRESH MATERIALIZED VIEW … WITH NO DATA. An unpopulated matview
   * contributes its column shape and no rows, matching PostgreSQL planning.
   */
  allowUnpopulatedMatviews?: boolean;
  /**
   * Subquery and catalog memo of the statement being executed (#765). Copied into every env of the
   * same statement; an env a function, trigger or DO block builds for its own statements has none.
   */
  stmtCache?: StatementCache;
  /**
   * Type-check only: every base relation reads as empty. Set while a zero-row type probe checks an
   * EXISTS subquery, whose result type is always bool, so the subquery is analysed but never run.
   */
  shapeOnly?: boolean;
}

export function childEnv(env: ExecEnv, outer: RowScope | null): ExecEnv {
  return {
    executionTrace: env.executionTrace,
    ctx: env.ctx,
    params: env.params,
    ctes: env.ctes,
    outer,
    allowUnpopulatedMatviews: env.allowUnpopulatedMatviews,
    stmtCache: env.stmtCache,
    ...(env.shapeOnly ? { shapeOnly: true } : {}),
  };
}

export function withCtes(env: ExecEnv, ctes: Map<string, Relation>): ExecEnv {
  return {
    executionTrace: env.executionTrace,
    ctx: env.ctx,
    params: env.params,
    ctes,
    outer: env.outer,
    allowUnpopulatedMatviews: env.allowUnpopulatedMatviews,
    stmtCache: env.stmtCache,
    ...(env.shapeOnly ? { shapeOnly: true } : {}),
  };
}

/** Final result surfaced by the API layer. */
export interface ExecResult {
  columns: Array<{ name: string; type: TypeId; mod?: TypeMod | null }>;
  rows: Datum[][];
  command: string;
  rowCount: number;
}

export function relationResult(rel: Relation, command: string): ExecResult {
  const visible = rel.columns.map((c, i) => ({ i, c })).filter(({ c }) => !c.hidden);
  return {
    columns: visible.map(({ c }) => ({ name: c.name, type: c.type, mod: c.mod ?? null })),
    rows: rel.rows.map((r) => visible.map(({ i }) => r[i] ?? null)),
    command,
    rowCount: rel.rows.length,
  };
}

export function commandResult(command: string, rowCount: number): ExecResult {
  return { columns: [], rows: [], command, rowCount };
}

/** What the parser calls a function that PostgreSQL's grammar calls something else (or nothing). */
const INTERNAL_FUNCTION_LABELS: Record<string, string> = {
  __any_array: "?column?",
  __all_array: "?column?",
  __overlaps: "overlaps",
  __is_json: "?column?",
};

/**
 * PostgreSQL's FigureColname: the label of an expression and how strongly it names it. A column
 * reference or function call (2) beats the type name of a cast around it (1), which beats nothing (0).
 */
function figureColumnName(e: import("../ast/nodes.ts").Expr): { name: string; strength: number } {
  const named = (name: string, strength = 2) => ({ name, strength });
  switch (e.type) {
    case "colref":
      return named(e.parts[e.parts.length - 1]!);
    case "func": {
      const name = e.name[e.name.length - 1]!;
      if (name in SQLJSON_INTERNAL) return named(SQLJSON_INTERNAL[name]!);
      return name in INTERNAL_FUNCTION_LABELS ? named(INTERNAL_FUNCTION_LABELS[name]!, 0) : named(name);
    }
    case "cast": {
      const inner = figureColumnName(e.expr);
      if (inner.strength > 1) return inner;
      const last = e.target.parts[e.target.parts.length - 1]!;
      // the grammar spells `int`, `boolean`, `double precision`... as their pg_catalog names (int4, bool, float8)
      return named(e.target.parts.length === 1 ? (normalizeTypeName(last) ?? last) : last, 1);
    }
    case "collate":
      return figureColumnName(e.expr);
    case "case": {
      const otherwise = e.elseExpr ? figureColumnName(e.elseExpr) : null;
      return otherwise && otherwise.strength > 1 ? otherwise : named("case", 1);
    }
    case "array_ctor":
    case "array_query":
      return named("array");
    case "row":
      return named("row");
    case "subquery_expr":
      if (e.kind === "exists") return named("exists");
      return e.kind === "scalar" ? (outputColumnName(e.query.body) ?? named("?column?", 0)) : named("?column?", 0);
    case "bool_lit":
      return named("bool", 1);
    case "extract":
      return named("extract");
    case "position":
      return named("position");
    case "substring_sql":
      return named("substring");
    case "overlay":
      return named("overlay");
    case "trim":
      return named(e.side === "leading" ? "ltrim" : e.side === "trailing" ? "rtrim" : "btrim");
    case "field_select":
      return e.field === "*" ? named("?column?", 0) : named(e.field);
    case "at_time_zone":
      return named("timezone");
    case "grouping_func":
      return named("grouping");
    case "subscript":
      return figureColumnName(e.base);
    default:
      return named("?column?", 0);
  }
}

/** A scalar subquery is named after the column it returns, unless that is one of a `*`. */
function outputColumnName(body: import("../ast/nodes.ts").SelectBody): { name: string; strength: number } | null {
  if (body.type === "values") return { name: "column1", strength: 2 };
  if (body.type !== "select_core") return outputColumnName(body.left);
  const target = body.targets[0];
  if (!target || target.expr.type === "star") return null;
  return { name: target.alias ?? inferColumnName(target.expr), strength: 2 };
}

/** column name PG infers for an expression without an alias */
export function inferColumnName(e: import("../ast/nodes.ts").Expr): string {
  return figureColumnName(e).name;
}

export type { EngineCtx };
