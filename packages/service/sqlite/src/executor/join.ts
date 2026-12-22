import type { Expr, FromItem, JoinFrom } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import type { EvalContext } from "../expressions/context.ts";
import { evalExpr } from "../expressions/eval.ts";
import { conjunctions, hasSubquery } from "../expressions/walk.ts";
import type { Found, Wanted } from "../planner/access.ts";
import type { Row, Rowid } from "../storage/row.ts";
import { type CellInfo, type Place, RowShape, starLists } from "../storage/row-shape.ts";
import { isTruthySql, type SqlValue } from "../types/value.ts";
import type { ExecutionEnv, Need, RowContext } from "./env.ts";
import { type Clause, isRepeatable, Names } from "./names.ts";
import type { SortTerm } from "./order.ts";
import { Relation } from "./relation.ts";
import { JoinedRow, JoinedShape, placesOf, type ScopeRow, StoredRow } from "./rows.ts";
import { type Plan, type Reader, relationSource, type Source, sourceOf } from "./source.ts";

/** Which rows a join keeps when they have no match: none, those before it, those of its own source, or both. */
type Pairing = "inner" | "left" | "right" | "full";

const PAIRINGS: Record<JoinFrom["joinType"], Pairing> = {
  CROSS: "inner",
  INNER: "inner",
  LEFT: "left",
  RIGHT: "right",
  FULL: "full",
};

const keepsOwn = (pairing: Pairing): boolean => pairing === "right" || pairing === "full";
const keepsEarlier = (pairing: Pairing): boolean => pairing === "left" || pairing === "full";

/** A source and how its rows go with those of the sources before it. */
interface Part {
  source: Source;
  pairing: Pairing;
  on: Expr[];
  using: string[] | null;
}

/** A condition on joined rows. */
interface Term {
  expr: Expr;
  inputs: ReadonlySet<number>;
  /** The part whose ON it is from, or the last one for WHERE. */
  home: number;
}

/** An order that the rows are wanted in. */
export type WantedOrder = readonly { expr: Expr; term: SortTerm }[];

/** The FROM of a query: its sources, and the shape of the rows that they join to. */
export class From {
  readonly shape: RowShape;
  readonly needs: readonly Need[];
  readonly varies: boolean;
  private readonly parts: readonly Part[];
  /** For each part, the values that USING or NATURAL says are equal. */
  private readonly equal: readonly (readonly [number, number])[][];

  constructor(
    items: readonly FromItem[],
    private readonly env: ExecutionEnv,
    parent: EvalContext | undefined,
  ) {
    this.parts = items.flatMap((item) => partsOf(item, env, parent));
    this.needs = this.parts.flatMap(({ source }) => source.needs);
    this.varies = this.parts.some(({ source }) => source.varies);
    const [first] = this.parts;
    if (this.parts.length === 1) {
      this.shape = first!.source.shape;
      this.equal = [[]];
    } else {
      const joined = joinParts(this.parts);
      this.shape = joined.shape;
      this.equal = joined.equal;
    }
  }

  /** Work out how to read the rows that `where` is true for. */
  plan(names: Names, where: readonly Expr[], clause: Clause = {}, wanted: WantedOrder = []): Join {
    const args = this.parts.map(({ source }) => source.args?.map((arg) => names.bind(arg)));
    const terms: Term[] = [];
    const last = this.parts.length - 1;
    const add = (home: number) => (expr: Expr) => {
      for (const term of conjunctions(expr).flatMap(splitBetween))
        terms.push({ expr: term, inputs: names.inputsOf(term), home });
    };
    const matching = this.parts.map(({ pairing, on }, index) => {
      const conditions = on.map((expr) => names.bind(expr, clause));
      for (const [left, right] of this.equal[index]!)
        conditions.push({ type: "binary", op: "=", left: names.columnAt(left), right: names.columnAt(right) });
      if (pairing !== "inner") return conditions.flatMap(conjunctions).flatMap(splitBetween);
      conditions.forEach(add(index));
      return [];
    });
    where.forEach(add(last));
    return new Join(this.env, names, this.parts, args, matching, terms, wanted);
  }
}

function partsOf(item: FromItem, env: ExecutionEnv, parent: EvalContext | undefined): Part[] {
  if (item.type !== "join") return [{ source: sourceOf(item, env, parent), pairing: "inner", on: [], using: null }];
  const pairing = PAIRINGS[item.joinType];
  const on = item.on ? [item.on] : [];
  const left = partsOf(item.left, env, parent);
  if (pairing === "inner" && !item.using && isInner(item.right)) {
    const right = partsOf(item.right, env, parent);
    right[right.length - 1]!.on.push(...on);
    return [...left, ...right];
  }
  const source = item.right.type === "join" ? joinSource(item.right, env, parent) : sourceOf(item.right, env, parent);
  return [...left, { source, pairing, on, using: item.using }];
}

const isInner = (item: FromItem): boolean =>
  item.type !== "join" ||
  (PAIRINGS[item.joinType] === "inner" && !item.using && isInner(item.left) && isInner(item.right));

/** A join in parentheses that has to be made before the one around it. */
function joinSource(item: JoinFrom, env: ExecutionEnv, parent: EvalContext | undefined): Source {
  const from = new From([item], env, parent);
  const names = new Names(env, env.createCursor(from.shape, parent));
  const join = from.plan(names, []);
  const { cells } = from.shape;
  return relationSource(new RowShape(cells), [...from.needs, ...names.needs], (outer) => {
    const ctx = env.createCursor(from.shape, outer);
    const rows: SqlValue[][] = [];
    join.read(ctx, outer).each(() => {
      rows.push(cells.map((_, position) => ctx.at(position)));
      return false;
    });
    return new Relation({ columns: cells }, rows);
  });
}

function joinParts(parts: readonly Part[]): { shape: JoinedShape; equal: [number, number][][] } {
  const cells: CellInfo[] = [];
  const places: Place[] = [];
  const equal = parts.map(({ source, pairing, using }, index) => {
    const start = cells.length;
    const own = source.shape.cells;
    // An empty list stands for NATURAL.
    const names = using?.length === 0 ? own.filter((cell) => visibleAt(cells, cell.name) >= 0) : (using ?? []);
    const pairs: [number, number][] = [];
    const seen = new Set<string>();
    cells.push(...own);
    places.push(...placesOf(source.shape, index));
    for (const item of names) {
      if (typeof item !== "string" && !starLists(item, null)) continue;
      const name = typeof item === "string" ? item : item.name;
      if (seen.has(name.toLowerCase())) continue;
      seen.add(name.toLowerCase());
      const left = visibleAt(cells.slice(0, start), name);
      const position = visibleAt(own, name);
      if (left < 0 || position < 0)
        throw new SqliteError(`cannot join using column ${name} - column not present in both tables`, "other");
      const right = start + position;
      const before = cells[left]!.merged ?? left;
      pairs.push([before, right]);
      cells[right] = { ...cells[right]!, hiddenByUsing: true };
      if (!keepsOwn(pairing)) continue;
      cells[left] = { ...cells[left]!, merged: cells.length };
      cells.push({ ...cells[left]!, table: null, tableLower: null, merged: undefined, qualifiedOnly: true });
      places.push(orElse(places[before]!, places[right]!));
    }
    return pairs;
  });
  return { shape: new JoinedShape(cells, places), equal };
}

/** The first column that the name alone can mean. */
const visibleAt = (cells: readonly CellInfo[], name: string): number =>
  cells.findIndex((cell) => starLists(cell, null) && cell.name.toLowerCase() === name.toLowerCase());

const orElse = (place: Place, other: Place): Place => ({
  ...place,
  otherwise: place.otherwise ? orElse(place.otherwise, other) : other,
});

/** `x BETWEEN a AND b` as two terms, either of which an index can serve. */
function splitBetween(expr: Expr): Expr[] {
  if (expr.type !== "between" || expr.not || expr.expr.type !== "column") return [expr];
  const { expr: value, lower, upper } = expr;
  return [
    { type: "binary", op: ">=", left: value, right: lower },
    { type: "binary", op: "<=", left: value, right: upper },
  ];
}

/** One source in the order that the rows are put together in. */
interface Level {
  input: number;
  pairing: Pairing;
  plan: Plan;
  /** What makes a row of an outer join match those before it. */
  matching: readonly Expr[];
  /** What a joined row has to pass once it has this source. */
  filter: readonly Expr[];
  /** The arguments of a table function. */
  args: readonly Expr[] | undefined;
  /** They depend on the rows of other sources, so it is called again for each of those. */
  varies: boolean;
}

/** The rows of a join, about to be read. */
export interface Reading {
  /** They come in the order that was wanted. */
  readonly ordered: boolean;
  /** How many there are, or null when only reading them tells. */
  total(): number | null;
  /** Puts each row into the context in turn, and calls `visit` until it returns true. */
  each(visit: () => boolean): void;
}

const NO_ROWS: Reading = { ordered: true, total: () => 0, each: () => {} };
/** What a query without FROM reads. */
const ONE_ROW: Reading = {
  ordered: true,
  total: () => 1,
  each: (visit) => {
    visit();
  },
};

function passes(terms: readonly Expr[], ctx: EvalContext): boolean {
  for (const term of terms) if (isTruthySql(evalExpr(term, ctx)) !== true) return false;
  return true;
}

/** How to read the rows of FROM that the conditions of a query are true for. */
export class Join {
  private readonly shape: RowShape;
  /** Conditions that no source takes part in. One that is not true leaves no rows at all. */
  private readonly guards: Expr[] = [];
  private readonly terms: Term[] = [];
  /** The sources that can be read in any order without changing which rows there are. */
  private readonly free: number;
  private readonly inOrder: Level[];
  /** Orders that start with a source for which a condition alone picks some rows. */
  private readonly others: { levels: Level[]; size: (ctx: RowContext, parent?: EvalContext) => number }[] | null;

  constructor(
    private readonly env: ExecutionEnv,
    private readonly names: Names,
    private readonly parts: readonly Part[],
    private readonly args: readonly (readonly Expr[] | undefined)[],
    private readonly matching: readonly (readonly Expr[])[],
    terms: readonly Term[],
    private readonly wanted: WantedOrder,
  ) {
    this.shape = names.shape;
    const outer = parts.findIndex(({ pairing }) => pairing !== "inner");
    this.free = outer < 0 ? parts.length : outer;
    for (const term of terms) {
      const constant = term.inputs.size === 0 && isRepeatable(term.expr);
      const everywhere = !parts.some(({ pairing }, index) => index > term.home && keepsOwn(pairing));
      if (parts.length === 0 || (constant && everywhere)) this.guards.push(term.expr);
      else this.terms.push(term);
    }
    const natural = parts.length > 1 ? this.inTurn() : parts.map((_, index) => index);
    this.inOrder = this.levels(natural, true);
    const movable = natural.every((input, index) => input === index) && !args.some((list) => list?.length);
    this.others = movable && this.free > 1 ? this.startsElsewhere() : null;
  }

  /** Reads no more than the first `take` rows, or all of them when they are not in the wanted order. */
  read(ctx: RowContext, parent?: EvalContext, take = Number.POSITIVE_INFINITY): Reading {
    if (!passes(this.guards, ctx)) return NO_ROWS;
    if (this.parts.length === 0) return ONE_ROW;
    const row =
      this.parts.length === 1 ? new StoredRow(this.shape, null) : new JoinedRow(this.shape as JoinedShape, []);
    ctx.row = row;
    const limit = this.wanted.length === 0 ? take : undefined;
    const run = new Run(this.inOrder, ctx, row, parent, this.parts.length, limit);
    let first: Found | undefined;
    const find = (): Found => {
      first ??= run.find(0, take);
      return first;
    };
    const { inOrder } = this;
    const others = this.others;
    // The order that turns out best the first time is kept while the statement runs.
    const levels = others ? this.env.note(this, () => this.choose(others, find(), take, ctx, parent)) : inOrder;
    if (levels === inOrder) return run.reading(find());
    return new Run(levels, ctx, row, parent, this.parts.length).regrouped(this.free);
  }

  /** The sources in turn, but each table function after those that its arguments are from. */
  private inTurn(): number[] {
    const waiting = this.parts.map((_, index) => index);
    const order: number[] = [];
    while (waiting.length > 0) {
      const ready = waiting.findIndex((input) =>
        (this.args[input] ?? []).every((arg) => [...this.names.inputsOf(arg)].every((other) => order.includes(other))),
      );
      order.push(...waiting.splice(Math.max(0, ready), 1));
    }
    return order;
  }

  /** The conditions that can be tested once each source of `order` is there, by its level. */
  private placed(order: readonly number[]): Term[][] {
    if (order.length === 1) return [this.terms];
    const depth = new Map(order.map((input, level) => [input, level]));
    const filters = order.map((): Term[] => []);
    for (const term of this.terms) {
      // A join that keeps rows of its own makes some that have nothing from the sources before it.
      let level = 0;
      this.parts.forEach(({ pairing }, index) => {
        if (index <= term.home && keepsOwn(pairing)) level = index;
      });
      for (const input of term.inputs) level = Math.max(level, depth.get(input)!);
      filters[level]!.push(term);
    }
    return filters;
  }

  private levels(order: readonly number[], natural: boolean): Level[] {
    const filters = this.placed(order);
    return order.map((input, level) => {
      const { source, pairing } = this.parts[input]!;
      const matching = this.matching[input]!;
      const filter = filters[level]!;
      const own = filter.filter(
        (term) => pairing === "inner" || (pairing === "right" && [...term.inputs].every((from) => from === input)),
      );
      const known = new Set(order.slice(0, level));
      const args = this.args[input];
      const wanted =
        natural && level === 0 && !this.parts.some((part) => keepsOwn(part.pairing)) ? this.wantedOf(input) : [];
      return {
        input,
        pairing,
        plan: source.plan([...matching, ...own.map((term) => term.expr)], this.view(input, known), wanted),
        matching,
        // A subquery costs the most, so it is asked only about rows that pass the rest.
        filter: [...filter]
          .sort((a, b) => Number(hasSubquery(a.expr)) - Number(hasSubquery(b.expr)))
          .map((term) => term.expr),
        args,
        varies: args?.some((arg) => this.names.inputsOf(arg).size > 0) ?? false,
      };
    });
  }

  private view(input: number, known: ReadonlySet<number>): Parameters<Source["plan"]>[1] {
    const { names, shape } = this;
    return {
      subject: (expr) => {
        if (expr.type === "collate") return this.view(input, known).subject(expr.expr);
        if (expr.type === "column" && expr.position !== undefined) {
          const place = shape.placeAt(expr.position);
          return place.source === input && !place.otherwise ? place.offset : null;
        }
        const inputs = names.inputsOf(expr);
        return inputs.size === 1 && inputs.has(input) && !hasSubquery(expr) && isRepeatable(expr) ? expr : null;
      },
      known: (expr) => isRepeatable(expr) && [...names.inputsOf(expr)].every((other) => known.has(other)),
      uses: (offset) =>
        [...names.used].some((position) => {
          for (let place: Place | undefined = shape.placeAt(position); place; place = place.otherwise)
            if (place.source === input && place.offset === offset) return true;
          return false;
        }),
    };
  }

  /** The wanted order in terms of one source, or none when another takes part in it. */
  private wantedOf(input: number): Wanted[] {
    const { subject } = this.view(input, new Set());
    const wanted: Wanted[] = [];
    for (const { expr, term } of this.wanted) {
      const about = subject(expr);
      if (about === null) return [];
      wanted.push({ ...term, subject: about });
    }
    return wanted;
  }

  private startsElsewhere(): Join["others"] {
    const others: NonNullable<Join["others"]> = [];
    for (let start = 1; start < this.free; start++) {
      const own = this.terms.filter(({ inputs }) => inputs.size === 1 && inputs.has(start)).map((term) => term.expr);
      const plan = own.length > 0 ? this.parts[start]!.source.plan(own, this.view(start, new Set())) : null;
      if (!plan?.restricts) continue;
      const order = this.connectedFrom(start);
      if (!order) continue;
      const levels = this.levels(
        [...order, ...this.parts.slice(this.free).map((_, index) => this.free + index)],
        false,
      );
      others.push({ levels, size: (ctx, outer) => plan.open(outer).find(ctx).count });
    }
    return others.length > 0 ? others : null;
  }

  /** The free sources from `start` on, each found by what those before it have, or null when one cannot be. */
  private connectedFrom(start: number): number[] | null {
    const order = [start];
    while (order.length < this.free) {
      const known = new Set(order);
      const next = this.parts.findIndex(({ source }, input) => {
        if (input >= this.free || known.has(input)) return false;
        const linked = this.terms.filter(
          ({ inputs }) =>
            inputs.has(input) && inputs.size > 1 && [...inputs].every((other) => other === input || known.has(other)),
        );
        return (
          linked.length > 0 &&
          source.plan(
            linked.map((term) => term.expr),
            this.view(input, known),
          ).restricts
        );
      });
      if (next < 0) return null;
      order.push(next);
    }
    return order;
  }

  /** Another order only when it is sure to read far fewer rows, as its rows have to be sorted back. */
  private choose(
    others: NonNullable<Join["others"]>,
    first: Found,
    take: number,
    ctx: RowContext,
    parent: EvalContext | undefined,
  ): Level[] {
    let levels = this.inOrder;
    let least = first.count / 4;
    const streams = this.wanted.length === 0 || first.ordered;
    for (const other of others) {
      const size = other.size(ctx, parent);
      if (size >= least) continue;
      // Reading in order may stop early: about one in first.count / size of its rows is part of the result.
      if (streams && size * size >= take * first.count) continue;
      least = size;
      levels = other.levels;
    }
    return levels;
  }
}

/** One reading of a join. */
class Run {
  private readonly readers: Reader[] = [];
  /** By source, the rowids of the rows that had a match, where those that have none are wanted too. */
  private readonly matched: (Set<Rowid> | undefined)[] = [];
  private visit: () => boolean = () => false;
  private readonly last: number;

  constructor(
    private readonly levels: readonly Level[],
    private readonly ctx: RowContext,
    private readonly row: ScopeRow,
    private readonly parent: EvalContext | undefined,
    inputs: number,
    /** Rows that are read at most. */
    private readonly limit?: number,
  ) {
    this.last = levels.length;
    for (let input = 0; input < inputs; input++) row.put(input, null);
  }

  /** The rows of a level that may go with the ones chosen for the levels before it. */
  find(depth: number, take?: number): Found {
    return this.reader(this.levels[depth]!).find(this.ctx, take);
  }

  reading(first: Found): Reading {
    const [level] = this.levels;
    return {
      ordered: first.ordered,
      total: () => {
        const plain = this.last === 1 && level!.filter.every((term) => first.applied.includes(term));
        return plain ? first.total() : null;
      },
      each: (visit) => {
        this.visit = visit;
        if (!this.join(0, first)) this.unmatched();
      },
    };
  }

  /** The same rows in the order of the first `count` sources, which are read in another. */
  regrouped(count: number): Reading {
    return {
      ordered: false,
      total: () => null,
      each: (visit) => {
        const inputs = Array.from({ length: count }, (_, input) => input);
        const readers = new Map(this.levels.map((level) => [level.input, level]));
        const groups: (Row | null)[][] = [];
        this.visit = () => {
          groups.push(inputs.map((input) => this.row.from(input)));
          return false;
        };
        this.join(0, this.find(0), count);
        groups.sort((left, right) => {
          for (const input of inputs) {
            const order = this.reader(readers.get(input)!).compare(left[input]!, right[input]!);
            if (order !== 0) return order;
          }
          return 0;
        });
        this.visit = visit;
        for (const group of groups) {
          for (const input of inputs) this.row.put(input, group[input]!);
          if (this.next(count)) return;
        }
        for (const input of inputs) this.row.put(input, null);
        this.unmatched();
      },
    };
  }

  private reader({ input, plan, args, varies, filter }: Level): Reader {
    const known = varies ? undefined : this.readers[input];
    if (known) return known;
    const values = args?.map((arg) => evalExpr(arg, this.ctx));
    // When nothing else decides which rows are read, no more than those have to be worked out.
    const reader = plan.open(this.parent, values, this.last === 1 && filter.length === 0 ? this.limit : undefined);
    this.readers[input] = reader;
    return reader;
  }

  private next(depth: number, end = this.last): boolean {
    return depth === end ? this.visit() : this.join(depth, this.find(depth), end);
  }

  /** Goes through the rows of a level, and with each through those of the next. Returns true to stop. */
  private join(depth: number, found: Found, end = this.last): boolean {
    const { input, pairing, matching, filter } = this.levels[depth]!;
    const match = without(matching, found.applied);
    const rest = without(filter, found.applied);
    let matched: Set<Rowid> | undefined;
    if (keepsOwn(pairing)) {
      matched = this.matched[input] ?? new Set();
      this.matched[input] = matched;
    }
    let any = false;
    for (const row of found.rows) {
      this.row.put(input, row);
      if (!passes(match, this.ctx)) continue;
      any = true;
      matched?.add(row.rowid);
      if (passes(rest, this.ctx) && this.next(depth + 1, end)) return true;
    }
    this.row.put(input, null);
    return !any && keepsEarlier(pairing) && passes(filter, this.ctx) && this.next(depth + 1, end);
  }

  /** The rows of RIGHT and FULL joins that went with none, each with NULLs for the sources before it. */
  private unmatched(): void {
    for (let depth = 0; depth < this.last; depth++) {
      const level = this.levels[depth]!;
      if (!keepsOwn(level.pairing)) continue;
      for (const row of this.reader(level).all()) {
        if (this.matched[level.input]?.has(row.rowid)) continue;
        this.row.put(level.input, row);
        if (passes(level.filter, this.ctx) && this.next(depth + 1)) return;
      }
      this.row.put(level.input, null);
    }
  }
}

const without = (terms: readonly Expr[], applied: readonly Expr[]): readonly Expr[] =>
  terms.length === 0 || applied.length === 0 ? terms : terms.filter((term) => !applied.includes(term));
