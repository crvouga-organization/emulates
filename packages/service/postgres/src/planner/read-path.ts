import type { Expr, OrderByItem } from "../ast/nodes.ts";
import { type ExecEnv, RowScope } from "../executor/relation.ts";
import { evalPredicate, evalScalar } from "../executor/select.ts";
import { OrderIndex } from "../indexes/index.ts";
import { valueKey } from "../indexes/keys.ts";
import { columnsIndex } from "../indexes/lookup.ts";
import { datumWidth, recordIndexUsage, relationUsage, usageTrackingEnabled } from "../schema/statistics.ts";
import type { ColumnMeta, IndexMeta, TableData } from "../storage/database-state.ts";
import { castTo, isTextType } from "../types/cast.ts";
import { compareCollated, compareText, resolveCollation } from "../types/collation.ts";
import { datumCompare } from "../types/compare.ts";
import { isMultirangeType } from "../types/multirange.ts";
import { isRangeType } from "../types/range-types.ts";
import { type Datum, isArrayType, isCompositeType, isEnumType, type TypeId } from "../types/value.ts";
import { conjunctions } from "./access.ts";

export interface ReadPath {
  kind: "Seq Scan" | "Index Scan" | "Bitmap Heap Scan";
  index?: IndexMeta;
  rows: number;
  cost: number;
  startup: number;
  width: number;
  conditions: Bound[];
  ordered: boolean;
  searches: number;
}
function compareKey(env: ExecEnv, type: TypeId, a: Datum, b: Datum): number {
  return ["text", "varchar", "bpchar", "name"].includes(type) && typeof a === "string" && typeof b === "string"
    ? compareText(env.ctx.state, a, b)
    : datumCompare(type, a, b, env.ctx);
}
interface Bound {
  column: string;
  op: string;
  values: Datum[];
  type: TypeId;
}
const literals = new Set(["number_lit", "string_lit", "bool_lit", "null_lit", "param"]);
function bound(env: ExecEnv, table: TableData, alias: string, expression: Expr): Bound | null {
  let column: Expr, op: string, exprs: Expr[];
  if (expression.type === "binop" && ["=", ">", ">=", "<", "<="].includes(expression.op)) {
    column = expression.left.type === "colref" ? expression.left : expression.right;
    exprs = [column === expression.left ? expression.right : expression.left];
    op =
      column === expression.left
        ? expression.op
        : { ">": "<", ">=": "<=", "<": ">", "<=": ">=", "=": "=" }[expression.op]!;
  } else if (expression.type === "in_expr" && !expression.not && expression.list) {
    column = expression.left;
    exprs = expression.list;
    op = "in";
  } else return null;
  if (
    column.type !== "colref" ||
    column.parts.length > 2 ||
    (column.parts.length === 2 && column.parts[0] !== alias) ||
    exprs.some((e) => !literals.has(e.type))
  )
    return null;
  const name = column.parts.at(-1)!;
  const col = table.columns.find((c) => c.name === name);
  if (!col || col.domain || col.collate) return null;
  const input = exprs.map((expr) => evalScalar(env, null, expr));
  if (
    ["int2", "int4", "int8", "oid"].includes(col.type.id) &&
    input.some((v) => v.t !== col.type.id && v.t !== "unknown" && v.v !== null && !Number.isInteger(Number(v.v)))
  )
    return null;
  let values: Datum[];
  try {
    values = input.map((value) => castTo(env.ctx, value, col.type.id, { explicit: true }).v);
  } catch {
    return null;
  } // The ordinary comparison handles widening and reports invalid operands.

  return { column: name, op, values, type: col.type.id };
}
function satisfies(env: ExecEnv, value: Datum, b: Bound): boolean {
  if (value === null) return false;
  return b.values.some((v) => {
    if (v === null) return false;
    const c = compareKey(env, b.type, value, v);
    return b.op === "=" || b.op === "in"
      ? c === 0
      : b.op === ">"
        ? c > 0
        : b.op === ">="
          ? c >= 0
          : b.op === "<"
            ? c < 0
            : c <= 0;
  });
}
function implies(env: ExecEnv, table: TableData, alias: string, predicates: Expr[], partial: Expr | null): boolean {
  if (!partial) return true;
  return conjunctions(partial).every((p) => {
    if (predicates.some((q) => JSON.stringify(q) === JSON.stringify(p))) return true;
    const wanted = bound(env, table, alias, p);
    if (!wanted) return false;
    return predicates.some((q) => {
      const given = bound(env, table, alias, q);
      if (!given || given.column !== wanted.column) return false;
      if (given.op === "=" || given.op === "in") return given.values.every((v) => satisfies(env, v, wanted));
      if (given.values[0] === null || wanted.values[0] === null) return false;
      const cmp = compareKey(env, wanted.type, given.values[0]!, wanted.values[0]!);
      if (given.op === ">" || given.op === ">=")
        return (
          (wanted.op === ">" || wanted.op === ">=") &&
          (cmp > 0 || (cmp === 0 && (given.op === ">" || wanted.op === ">=")))
        );
      if (given.op === "<" || given.op === "<=")
        return (
          (wanted.op === "<" || wanted.op === "<=") &&
          (cmp < 0 || (cmp === 0 && (given.op === "<" || wanted.op === "<=")))
        );
      return false;
    });
  });
}
export function chooseReadPath(
  env: ExecEnv,
  table: TableData,
  alias: string,
  where: Expr | null,
  order: readonly OrderByItem[] = [],
  hypothetical = false,
): ReadPath {
  const state = env.ctx.state,
    stats = state.tableStats.get(table.oid),
    count = table.rowCount();
  const width = table.columns.reduce(
    (sum, c, i) =>
      sum + (stats?.columns?.get(c.name)?.avgWidth ?? datumWidth(c.type.id, (count ? table.rowAt(0)[i] : 0) ?? 0)),
    0,
  );
  const pages = Math.max(1, stats?.pages ?? Math.ceil((count * (24 + width + 4)) / 8168));
  const seq: ReadPath = {
    kind: "Seq Scan",
    rows: where ? Math.max(1, Math.round(count * 0.5)) : count,
    cost: pages + count * (where ? 0.0125 : 0.01),
    startup: 0,
    width,
    conditions: [],
    ordered: false,
    searches: 1,
  };
  const terms = where ? conjunctions(where) : [];
  const bounds = terms.map((p) => bound(env, table, alias, p)).filter((p): p is Bound => p !== null);
  const indexes = [
    ...(state.schemas.get(table.schema)?.indexesOn(table.name) ?? []),
    ...(hypothetical ? [...state.hypotheticalIndexes.values()].filter((i) => i.tableOid === table.oid) : []),
  ];
  let best = seq;
  for (const index of indexes) {
    if (
      index.valid === false ||
      !["btree", "hash"].includes(index.method ?? "btree") ||
      index.columns.some((k) => !k.column || k.opclass) ||
      !implies(env, table, alias, terms, index.where)
    )
      continue;
    const first = index.columns[0]?.column;
    const usable = bounds.filter(
      (b) => b.column === first && ((index.method ?? "btree") !== "hash" || b.op === "=" || b.op === "in"),
    );
    const ordered =
      order.length > 0 &&
      order.every((o, i) => o.expr.type === "colref" && o.expr.parts.at(-1) === index.columns[i]?.column);
    if (!usable.length && !ordered) continue;
    const cs = first ? stats?.columns?.get(first) : undefined;
    const distinct = cs ? (cs.nDistinct < 0 ? -cs.nDistinct * count : cs.nDistinct) : 200;
    let estimate = count;
    const equality = usable.find((b) => b.op === "=" || b.op === "in");
    if (equality)
      estimate = Math.max(1, count / Math.max(1, distinct)) * equality.values.filter((v) => v !== null).length;
    else if (usable.length) {
      if (cs?.histogramBounds?.length)
        estimate =
          (count * cs.histogramBounds.filter((v) => usable.every((b) => satisfies(env, v, b))).length) /
          cs.histogramBounds.length;
      else estimate = count * (usable.length > 1 ? 0.05 : 0.333333);
    }
    if (index.unique && index.columns.every((k) => bounds.some((b) => b.column === k.column && b.op === "=")))
      estimate = 1;
    estimate = Math.min(count, Math.max(1, estimate));
    const bitmap =
      estimate > 8 &&
      Math.abs(cs?.correlation ?? 0) < 0.7 &&
      !ordered &&
      state.getSetting("enable_bitmapscan") !== "off";
    if (!bitmap && state.getSetting("enable_indexscan") === "off") continue;
    const cost =
      (bitmap
        ? 4 + estimate * 0.0125 + pages * Math.min(1, (estimate / Math.max(1, count)) * 4)
        : 4 + estimate * (Math.abs(cs?.correlation ?? 0) > 0.7 ? 0.015 : 0.03)) * (index.where ? 0.9 : 1);
    if (
      cost < best.cost ||
      (index.unique && estimate === 1) ||
      state.getSetting("enable_seqscan") === "off" ||
      (ordered && !where)
    )
      best = {
        kind: bitmap ? "Bitmap Heap Scan" : "Index Scan",
        index,
        rows: Math.round(estimate),
        cost,
        startup: bitmap ? 4 + estimate * 0.005 : 0.28,
        width,
        conditions: usable,
        ordered,
        searches: 1,
      };
  }
  return best;
}
/** Types that hold values of other types, whose order may change with those. */
const isNested = (type: TypeId): boolean =>
  isArrayType(type) || isCompositeType(type) || isRangeType(type) || isMultirangeType(type) || type === "record";

/** How the values of a column are ordered. The name stands for all that the order depends on. */
function columnOrder(env: ExecEnv, column: ColumnMeta): { name: string; compare: (a: Datum, b: Datum) => number } {
  const type = column.type.id;
  if (isTextType(type)) {
    const collation = resolveCollation(env.ctx.state, column.collate ?? env.ctx.state.defaultCollation);
    const { schema, name, locale, deterministic } = collation;
    return {
      name: JSON.stringify([schema, name, locale, deterministic]),
      compare: (a, b) => compareCollated(collation, a as string, b as string),
    };
  }
  if (isEnumType(type)) {
    const labels = env.ctx.enumLabels(type) ?? [];
    const places = new Map(labels.map((label, place) => [label, place]));
    const placeOf = (label: Datum) => places.get(label as string) ?? labels.length;
    return { name: JSON.stringify(labels), compare: (a, b) => placeOf(a) - placeOf(b) };
  }
  return { name: "", compare: (a, b) => datumCompare(type, a, b) };
}

/** The rows of `table` in the order of its column `at`, without the ones that `where` leaves out. */
export function orderIndex(env: ExecEnv, table: TableData, at: number, where: Expr | null = null): OrderIndex<ExecEnv> {
  const column = table.columns[at]!;
  const { name, compare } = columnOrder(env, column);
  const columns = where && table.columns.map((c) => ({ name: c.name, type: c.type.id, table: table.name }));
  const valueOf = (row: Datum[], env: ExecEnv): Datum | undefined =>
    where && !evalPredicate(env, new RowScope(columns!, row), where) ? undefined : (row[at] ?? null);
  const condition = where ? ` where ${JSON.stringify(where)}` : "";
  return table.derive(
    `order ${at} ${column.type.id} ${name}${condition}`,
    () => new OrderIndex(valueOf, compare, { remember: where !== null }),
    env,
  );
}

/** The positions of the rows an index path leads to. Rows that do not satisfy the whole WHERE may be among them. */
export function readIndexRows(env: ExecEnv, table: TableData, path: ReadPath): number[] {
  const index = path.index!;
  const at = table.columnIndex(index.columns[0]!.column!);
  const column = table.columns[at]!;
  const type = column.type.id;
  const { conditions } = path;
  const equality = conditions.find((b) => b.op === "=" || b.op === "in");
  // the values an equality asks for, once each and only those the other conditions admit
  const wanted = equality && [
    ...new Map(
      equality.values
        .filter((value) => value !== null && conditions.every((b) => satisfies(env, value, b)))
        .map((value) => [valueKey(type, value!), value]),
    ).values(),
  ];
  if (wanted && path.ordered) wanted.sort((a, b) => compareKey(env, type, a, b));

  let ids: number[];
  if (wanted && !index.where) {
    const lookup = columnsIndex(table, [{ at, type }]);
    ids = wanted.flatMap((value) => lookup.ids(valueKey(type, value!)));
  } else if (isNested(type)) {
    return recordRead(env, table, path, scanFor(env, table, path, at));
  } else {
    const order = orderIndex(env, table, at, index.where);
    if (wanted) {
      ids = wanted.flatMap((value) => order.ids(order.rank(value), order.rank(value, true)));
    } else {
      let from = 0;
      let to = conditions.length > 0 ? order.rank(null) : order.size;
      for (const { op, values } of conditions) {
        const value = values[0] ?? null;
        if (value === null) to = 0;
        else if (op === ">" || op === ">=") from = Math.max(from, order.rank(value, op === ">"));
        else to = Math.min(to, order.rank(value, op === "<="));
      }
      ids = order.ids(from, Math.max(from, to));
    }
  }
  return recordRead(
    env,
    table,
    path,
    ids.map((id) => table.positionOf(id)),
  );
}

/** What an index on a column of a nested type leads to, without keeping one. */
function scanFor(env: ExecEnv, table: TableData, path: ReadPath, at: number): number[] {
  const { type } = table.columns[at]!;
  const { where } = path.index!;
  const columns = table.columns.map((c) => ({ name: c.name, type: c.type.id, table: table.name }));
  const found: { position: number; value: Datum }[] = [];
  for (let position = 0; position < table.rowCount(); position++) {
    const row = table.rowAt(position);
    const value = row[at] ?? null;
    if (!path.conditions.every((b) => satisfies(env, value, b))) continue;
    if (where && !evalPredicate(env, new RowScope(columns, row), where)) continue;
    found.push({ position, value });
  }
  if (path.ordered) {
    found.sort((a, b) => {
      if (a.value === null || b.value === null) return a.value === b.value ? 0 : a.value === null ? 1 : -1;
      return compareKey(env, type.id, a.value, b.value);
    });
  }
  return found.map(({ position }) => position);
}

function recordRead(env: ExecEnv, table: TableData, path: ReadPath, hits: number[]): number[] {
  // Unordered SQL sources retain the engine's heap order, including volatile projection evaluation.
  if (!path.ordered || path.kind === "Bitmap Heap Scan") hits.sort((a, b) => a - b);
  recordIndexUsage(
    env.ctx.state,
    path.index!,
    hits.length,
    path.kind === "Bitmap Heap Scan" ? 0 : hits.length,
    path.searches,
  );
  if (path.kind === "Bitmap Heap Scan" && usageTrackingEnabled(env.ctx.state)) {
    // Bitmap heap fetches count for the table, not the individual index.
    const stats = relationUsage(env.ctx.state.usageStats.tables, table.oid);
    stats.tuplesFetched += BigInt(hits.length);
  }
  return hits;
}
