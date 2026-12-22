import type { Expr, FrameBound, FrameSpec, FunctionExpr, OrderByItem, WindowExpr, WindowSpec } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import { collationOf } from "../expressions/comparison.ts";
import type { EvalContext } from "../expressions/context.ts";
import { exprEquals } from "../expressions/equals.ts";
import { evalExpr } from "../expressions/eval.ts";
import { hasSubquery } from "../expressions/walk.ts";
import { asSqlReal, integerValueSql, isSqlReal, numberOf, type SqlValue, storageClassOf } from "../types/value.ts";
import { Aggregate } from "./aggregate.ts";
import type { ExecutionEnv } from "./env.ts";
import type { Names } from "./names.ts";
import { compareSortKeys, type SortTerm, sortKey, sortTerm } from "./order.ts";

/** The functions that only work over a window, and how many arguments each takes. */
const FUNCTIONS: ReadonlyMap<string, readonly [least: number, most: number]> = new Map([
  ["row_number", [0, 0]],
  ["rank", [0, 0]],
  ["dense_rank", [0, 0]],
  ["percent_rank", [0, 0]],
  ["cume_dist", [0, 0]],
  ["ntile", [1, 1]],
  ["lag", [1, 3]],
  ["lead", [1, 3]],
  ["first_value", [1, 1]],
  ["last_value", [1, 1]],
  ["nth_value", [2, 2]],
]);

export const isWindowFunction = (name: string): boolean => FUNCTIONS.has(name.toLowerCase());

/** Throws unless the function can be used over the window. */
export function checkWindow({ func, window }: WindowExpr, isScalar: (name: string) => boolean): void {
  const { name } = func;
  if (func.distinct) throw new SqliteError("DISTINCT is not supported for window functions", "unsupported");
  if (func.orderBy.length > 0) throw new SqliteError(`ORDER BY may not be used with non-aggregate ${name}()`, "other");
  if (func.type === "function") {
    const arity = FUNCTIONS.get(name.toLowerCase());
    if (!arity && isScalar(name)) throw new SqliteError(`${name}() may not be used as a window function`, "other");
    if (!arity) throw new SqliteError(`no such function: ${name}`, "other");
    const count = func.args === "*" ? 0 : func.args.length;
    if (count < arity[0] || count > arity[1])
      throw new SqliteError(`wrong number of arguments to function ${name}()`, "other");
    if (func.filter) throw new SqliteError("FILTER clause may only be used with aggregate window functions", "other");
  }
  const { frame, orderBy } = window;
  if (!frame) return;
  if (frame.type === "RANGE" && orderBy.length !== 1 && ("expr" in frame.start || "expr" in frame.end))
    throw new SqliteError("RANGE with offset PRECEDING/FOLLOWING requires one ORDER BY expression", "other");
  const rank = (bound: FrameBound): number => BOUNDS.indexOf(bound.kind);
  if (rank(frame.start) > rank(frame.end)) throw new SqliteError("unsupported frame specification", "unsupported");
}

/** The bounds of a frame from the first row that one can mean to the last. */
const BOUNDS: readonly FrameBound["kind"][] = [
  "unbounded_preceding",
  "preceding",
  "current_row",
  "following",
  "unbounded_following",
];

/** What a frame is when nothing is said about it: all rows up to the current one and those equal to it. */
const DEFAULT_FRAME: FrameSpec = {
  type: "RANGE",
  start: { kind: "unbounded_preceding" },
  end: { kind: "current_row" },
  exclude: null,
};

/** A row of the query that the windows look over, and what was worked out for it. */
export interface WindowRow {
  readonly computed: SqlValue[];
}

/** A window function in a query, and where in {@link WindowRow.computed} its value goes. */
interface Call {
  func: WindowExpr["func"];
  frame: FrameSpec;
  slot: number;
  aggregate: Aggregate | null;
}

/** The calls that look over the rows in the same order. */
interface Pass {
  partitionBy: readonly Expr[];
  orderBy: readonly OrderByItem[];
  terms: readonly SortTerm[];
  calls: Call[];
}

/** The window functions of a query. */
export class Windows {
  private readonly passes: Pass[] = [];

  /** Their values go after the first `offset` that are already in {@link WindowRow.computed}. */
  constructor(
    calls: readonly WindowExpr[],
    offset: number,
    private readonly env: ExecutionEnv,
    private readonly names: Names,
  ) {
    const { ctx } = names;
    for (const [index, { func, window }] of calls.entries()) {
      const call: Call = {
        func,
        frame: window.frame ?? DEFAULT_FRAME,
        slot: offset + index,
        aggregate: func.type === "aggregate" ? new Aggregate(func, env, ctx) : null,
      };
      const known = this.passes.find((pass) => sameOrder(pass, window));
      if (known) known.calls.push(call);
      else {
        const { partitionBy, orderBy } = window;
        const partitions = partitionBy.map((expr) => sortTerm({ dir: "ASC", nulls: null }, collationOf(expr, ctx)));
        const orders = orderBy.map((item) => sortTerm(item, collationOf(item.expr, ctx)));
        this.passes.push({ partitionBy, orderBy, terms: [...partitions, ...orders], calls: [call] });
      }
    }
  }

  /**
   * Works out the functions for each row, and returns the rows in the order this leaves them in: that
   * of the first window, where rows that are equal in it stay as the next window has them.
   */
  apply<T extends WindowRow>(rows: readonly T[], ctx: EvalContext, show: (row: T) => void): T[] {
    let current = [...rows];
    for (const pass of [...this.passes].reverse()) {
      const { terms, partitionBy, orderBy, calls } = pass;
      const exprs = [...partitionBy, ...orderBy.map((item) => item.expr)];
      const keyed = current.map((row) => {
        show(row);
        const values = exprs.map((expr) => evalExpr(expr, ctx));
        return { row, order: values[partitionBy.length] ?? null, key: sortKey(values, terms) };
      });
      if (terms.length > 0) keyed.sort((left, right) => compareSortKeys(left.key, right.key, terms));
      const partitions = terms.slice(0, partitionBy.length);
      for (let from = 0, to = 0; from < keyed.length; from = to) {
        const { key } = keyed[from]!;
        for (to = from + 1; to < keyed.length; to++) if (compareSortKeys(key, keyed[to]!.key, partitions) !== 0) break;
        const partition = new Partition(keyed.slice(from, to), terms, partitionBy.length);
        for (const call of calls) this.call(call, partition, ctx, show);
      }
      current = keyed.map(({ row }) => row);
    }
    return current;
  }

  private call<T extends WindowRow>(
    { func, frame, slot, aggregate }: Call,
    partition: Partition<T>,
    ctx: EvalContext,
    show: (row: T) => void,
  ): void {
    const { rows } = partition;
    const inputs = <I>(read: () => I): I[] =>
      rows.map(({ row }) => {
        show(row);
        return read();
      });
    const over = (): Frames => new Frames(frame, partition, (expr) => this.offset(expr));
    let values: SqlValue[];
    if (aggregate) {
      values = aggregateOver(
        aggregate,
        inputs(() => aggregate.input(ctx)),
        over(),
      );
    } else {
      const { args } = func as FunctionExpr;
      const read = inputs(() => (args === "*" ? [] : args.map((arg) => evalExpr(arg, ctx))));
      values = functionOver(func.name.toLowerCase(), read, partition, over);
    }
    for (let index = 0; index < rows.length; index++) rows[index]!.row.computed[slot] = values[index]!;
  }

  /** The value of an offset in a frame. It has to be the same for every row, so one that may not be is taken for NULL. */
  private offset(expr: Expr): SqlValue {
    if (hasSubquery(expr) || this.names.inputsOf(expr).size > 0) return null;
    return evalExpr(expr, this.env.createEvalContext());
  }
}

const sameOrder = (pass: Pass, { partitionBy, orderBy }: WindowSpec): boolean =>
  pass.partitionBy.length === partitionBy.length &&
  pass.orderBy.length === orderBy.length &&
  pass.partitionBy.every((expr, index) => exprEquals(expr, partitionBy[index]!)) &&
  pass.orderBy.every((item, index) => {
    const other = orderBy[index]!;
    return item.dir === other.dir && item.nulls === other.nulls && exprEquals(item.expr, other.expr);
  });

interface Keyed<T> {
  row: T;
  /** The value that a RANGE frame counts from. */
  order: SqlValue;
  key: SqlValue[];
}

/** Rows with the same values in PARTITION BY, in the order of the window. */
class Partition<T = unknown> {
  /** By row, which group of equal rows it is in. */
  readonly group: number[] = [];
  /** Where each group starts, and after the last one where the partition ends. */
  readonly starts: number[] = [];

  constructor(
    readonly rows: readonly Keyed<T>[],
    private readonly terms: readonly SortTerm[],
    private readonly width: number,
  ) {
    for (let index = 0; index < rows.length; index++) {
      if (index === 0 || compareSortKeys(rows[index - 1]!.key, rows[index]!.key, terms) !== 0) this.starts.push(index);
      this.group.push(this.starts.length - 1);
    }
    this.starts.push(rows.length);
  }

  get order(): SortTerm {
    return this.terms[this.width]!;
  }

  /** The position of the first row whose ORDER BY value comes at or after `value`, or after it with `after`. */
  seek(value: SqlValue, after: boolean): number {
    const terms = [this.order];
    const target = sortKey([value], terms);
    let low = 0;
    let high = this.rows.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      const sign = compareSortKeys([this.rows[middle]!.key[this.width]!], target, terms);
      if (sign < 0 || (after && sign === 0)) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}

/** The rows of a partition that a function looks at for each of them. */
class Frames {
  readonly exclude: FrameSpec["exclude"];
  private readonly from: (row: number) => number;
  private readonly to: (row: number) => number;

  constructor(
    { type, start, end, exclude }: FrameSpec,
    private readonly partition: Partition,
    offsetOf: (expr: Expr) => SqlValue,
  ) {
    this.exclude = exclude === "no_others" ? null : exclude;
    this.from = this.edge(type, start, false, offsetOf);
    this.to = this.edge(type, end, true, offsetOf);
  }

  /** The first row of the frame, and the one after its last. */
  at(row: number): [from: number, to: number] {
    const from = this.from(row);
    return [from, Math.max(from, this.to(row))];
  }

  /** The rows in the frame of `row` that EXCLUDE leaves in. */
  *within(row: number): Generator<number> {
    const { exclude } = this;
    const { group } = this.partition;
    const [from, to] = this.at(row);
    for (let other = from; other < to; other++) {
      const equal = group[other] === group[row];
      const excluded = other === row ? exclude !== "ties" : equal && exclude !== "current_row";
      if (!excluded) yield other;
    }
  }

  private edge(
    type: FrameSpec["type"],
    bound: FrameBound,
    end: boolean,
    offsetOf: (expr: Expr) => SqlValue,
  ): (row: number) => number {
    const { rows, group, starts } = this.partition;
    const after = end ? 1 : 0;
    const clamp = (value: number, most: number): number => Math.max(0, Math.min(value, most));
    switch (bound.kind) {
      case "unbounded_preceding":
        return () => 0;
      case "unbounded_following":
        return () => rows.length;
      case "current_row":
        return type === "ROWS" ? (row) => row + after : (row) => starts[group[row]! + after]!;
    }
    const offset = frameOffset(offsetOf(bound.expr), type === "RANGE", end);
    const back = bound.kind === "preceding";
    if (type === "RANGE") {
      const op = back === this.partition.order.desc ? "+" : "-";
      return (row) => this.partition.seek(shifted(rows[row]!.order, op, offset), end);
    }
    const distance = (back ? -1 : 1) * Number(offset) + after;
    if (type === "ROWS") return (row) => clamp(row + distance, rows.length);
    return (row) => starts[clamp(group[row]! + distance, starts.length - 1)]!;
  }
}

/** The value of an offset in a frame, which must be a number that is not negative. */
function frameOffset(value: SqlValue, range: boolean, end: boolean): number | bigint {
  const offset = numberOf(value);
  if (offset === null || offset < 0 || !(range || isWhole(offset)))
    throw new SqliteError(
      `frame ${end ? "ending" : "starting"} offset must be a non-negative ${range ? "number" : "integer"}`,
      "other",
    );
  return offset;
}

const isWhole = (number: number | bigint): boolean => typeof number === "bigint" || Number.isInteger(number);

/** `value` moved by the offset of a RANGE frame. Only a number can be; other values stay as they are. */
function shifted(value: SqlValue, op: "+" | "-", offset: number | bigint): SqlValue {
  const kind = storageClassOf(value);
  return kind === "integer" || kind === "real" ? calculate(value, op, offset) : value;
}

function calculate(left: SqlValue, op: "+" | "-", right: SqlValue): SqlValue {
  const operand = (value: SqlValue): Expr => ({ type: "literal", value });
  return evalExpr({ type: "binary", op, left: operand(left), right: operand(right) }, NO_CONTEXT);
}

const NO_CONTEXT: EvalContext = { resolveColumn: () => null, getParameter: () => null };

function aggregateOver(aggregate: Aggregate, inputs: readonly (SqlValue[] | null)[], frames: Frames): SqlValue[] {
  const values: SqlValue[] = [];
  let gathering = aggregate.start();
  let from = 0;
  let to = 0;
  let value: SqlValue | undefined;
  const add = (row: number): void => {
    const input = inputs[row]!;
    if (input) gathering.add(input);
  };
  for (let row = 0; row < inputs.length; row++) {
    if (frames.exclude) {
      gathering = aggregate.start();
      for (const other of frames.within(row)) add(other);
      values.push(gathering.value());
      continue;
    }
    const [start, end] = frames.at(row);
    // Most frames keep their first row and only grow, so what is known of the last one can be added to.
    if (start !== from || end < to) {
      gathering = aggregate.start();
      from = start;
      to = start;
      value = undefined;
    }
    if (value === undefined || end > to) {
      while (to < end) add(to++);
      value = gathering.value();
    }
    values.push(value);
  }
  return values;
}

function functionOver(
  name: string,
  args: readonly SqlValue[][],
  { rows, group, starts }: Partition,
  over: () => Frames,
): SqlValue[] {
  const size = rows.length;
  const each = (value: (row: number) => SqlValue): SqlValue[] => rows.map((_, row) => value(row));
  switch (name) {
    case "row_number":
      return each((row) => row + 1);
    case "rank":
      return each((row) => starts[group[row]!]! + 1);
    case "dense_rank":
      return each((row) => group[row]! + 1);
    case "percent_rank":
      return each((row) => asSqlReal(size > 1 ? starts[group[row]!]! / (size - 1) : 0));
    case "cume_dist":
      return each((row) => asSqlReal(starts[group[row]! + 1]! / size));
    case "ntile": {
      const buckets = Number(integerValueSql(args[0]![0]!));
      if (buckets <= 0) throw new SqliteError("argument of ntile must be a positive integer", "other");
      const small = Math.floor(size / buckets);
      const larger = size % buckets;
      // The first buckets take one row more, as long as there are any left over.
      const inLarger = larger * (small + 1);
      return each((row) =>
        row < inLarger ? Math.floor(row / (small + 1)) + 1 : larger + Math.floor((row - inLarger) / small) + 1,
      );
    }
    case "lag":
    case "lead":
      return each((row) => {
        const [, offset = 1, otherwise = null] = args[row]!;
        const target = calculate(row, name === "lag" ? "-" : "+", offset);
        const at = isSqlReal(target) ? target.value : target;
        return typeof at === "number" && at in args ? args[at]![0]! : otherwise;
      });
  }
  const frames = over();
  return each((row) => {
    const nth = name === "nth_value" ? ordinal(args[row]![1]!) : 1;
    if (frames.exclude) {
      const within = [...frames.within(row)];
      const at = within[name === "last_value" ? within.length - 1 : nth - 1];
      return at === undefined ? null : args[at]![0]!;
    }
    const [from, to] = frames.at(row);
    const at = name === "last_value" ? to - 1 : from + nth - 1;
    return at >= from && at < to ? args[at]![0]! : null;
  });
}

function ordinal(value: SqlValue): number {
  const number = numberOf(value);
  if (number === null || number <= 0 || !isWhole(number))
    throw new SqliteError("second argument to nth_value must be a positive integer", "other");
  return Number(number);
}
