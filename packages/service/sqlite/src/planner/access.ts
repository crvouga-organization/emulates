import type { BinaryExpr, BinaryOp, Expr, InExpr } from "../ast/nodes.ts";
import { SqliteError } from "../errors/index.ts";
import type { ExecutionEnv } from "../executor/env.ts";
import { compareNullsFirst, type SortTerm } from "../executor/order.ts";
import type { Relation } from "../executor/relation.ts";
import {
  type Comparison,
  comparisonKey,
  comparisonOf,
  comparisonsOf,
  membershipOf,
} from "../expressions/comparison.ts";
import type { EvalContext } from "../expressions/context.ts";
import { exprEquals } from "../expressions/equals.ts";
import { evalExpr } from "../expressions/eval.ts";
import { conjunctions, disjunctions } from "../expressions/walk.ts";
import type { IndexStore } from "../indexes/index.ts";
import type { DatabaseState } from "../storage/database-state.ts";
import type { Row, Rowid } from "../storage/row.ts";
import { type RowOrder, seek } from "../storage/row-order.ts";
import { ROWID } from "../storage/row-shape.ts";
import type { Table } from "../storage/table.ts";
import { normalizeForCollation } from "../types/collation.ts";
import { type SqlKey, sqlKey } from "../types/key.ts";
import { applyAffinity, isSqlReal, type SqlValue } from "../types/value.ts";

/** What a term or an index is about: a column by its offset, {@link ROWID}, or an expression over the columns. */
export type Subject = number | Expr;

/** How the terms of a query see the one table or relation whose rows are looked for. */
export interface View {
  /** The subject that `expr` is, or null when it is not one of this table. */
  subject(expr: Expr): Subject | null;
  /** Whether `expr` has a value before a row of the table is read. */
  known(expr: Expr): boolean;
}

export interface TableSource {
  table: Table;
  db: DatabaseState;
}

/** Rows that some of the terms are true for, found without testing every row. */
export interface Found {
  rows: Iterable<Row>;
  /** About how many there are. */
  count: number;
  /** The terms known to be true for all of them. */
  applied: readonly Expr[];
  /** They come in the wanted order. */
  ordered: boolean;
  /** Exactly how many there are, without reading them. */
  total(): number;
}

/** An order that rows are wanted in, so that they need no sorting when a path has them in it. */
export type Wanted = SortTerm & { subject: Subject };

type Side = "left" | "right";
const OTHER: Record<Side, Side> = { left: "right", right: "left" };

/** What a term says of one subject. Rows with other values cannot pass the term, so they need not be read. */
interface Restriction {
  readonly term: Expr;
  /** The restriction is all that the term says, so rows found by it pass the term. */
  readonly whole: boolean;
  readonly subject: Subject;
  readonly kind: "among" | "above" | "below";
  /** A bound itself is within the bound. */
  readonly inclusive: boolean;
  /** NULL is a value like any other, as it is for IS. Elsewhere nothing equals it or lies beyond it. */
  readonly nulls: boolean;
  /** The side of the comparison that the subject is on. */
  readonly side: Side;
  /** The values that the subject may have, and how they compare with it. null when it cannot tell. */
  read(ctx: EvalContext): Values | null;
}

interface Values {
  values: readonly SqlValue[];
  how: Comparison;
  /** Keeps what is made of many values for the next lookup with the same ones. */
  keep?<T>(name: string, make: () => T): T;
}

/** Each comparison as seen from its right-hand side. */
const FLIPPED: Partial<Record<BinaryOp, BinaryOp>> = {
  "=": "=",
  "==": "==",
  IS: "IS",
  "IS NOT DISTINCT FROM": "IS NOT DISTINCT FROM",
  "<": ">",
  "<=": ">=",
  ">": "<",
  ">=": "<=",
};

type Limit = Pick<Restriction, "kind" | "inclusive" | "nulls">;
const among: Limit = { kind: "among", inclusive: true, nulls: false };
const LIMITS: Partial<Record<BinaryOp, Limit>> = {
  "=": among,
  "==": among,
  IS: { ...among, nulls: true },
  "IS NOT DISTINCT FROM": { ...among, nulls: true },
  "<": { kind: "below", inclusive: false, nulls: false },
  "<=": { kind: "below", inclusive: true, nulls: false },
  ">": { kind: "above", inclusive: false, nulls: false },
  ">=": { kind: "above", inclusive: true, nulls: false },
};

function restrictionsOf(term: Expr, view: View): Restriction[] {
  if (term.type === "in" && !term.not) return membershipRestrictions(term, view);
  if (term.type !== "binary") return [];
  if (term.left.type === "row" || term.right.type === "row") return rowRestrictions(term, view);
  const { left, right, op } = term;
  const found: Restriction[] = [];
  if (op === "IS NOT" && right.type === "null") {
    const subject = view.subject(left);
    // NULL comes first in every order, so all other values are above it.
    const read = (): Values => ({ values: [null], how: { left: null, right: null } });
    if (subject !== null && typeof subject === "number")
      found.push({ term, whole: true, subject, side: "left", kind: "above", inclusive: false, nulls: true, read });
    return found;
  }
  for (const side of ["left", "right"] as const) {
    const seen = side === "left" ? op : FLIPPED[op];
    const limit = seen && LIMITS[seen];
    const value = term[OTHER[side]];
    const subject = limit ? view.subject(term[side]) : null;
    if (!limit || subject === null || !view.known(value)) continue;
    const read = (ctx: EvalContext): Values => ({
      values: [evalExpr(value, ctx)],
      how: ctx.plan!(term, () => comparisonOf(left, right, ctx)),
    });
    found.push({ term, whole: true, subject, side, ...limit, read });
  }
  return found;
}

/** `(a, b) = (1, 2)` restricts both, but `(a, b) < (1, 2)` only a, which may also be equal. */
function rowRestrictions(term: BinaryExpr, view: View): Restriction[] {
  const { left, right, op } = term;
  if (left.type !== "row" || right.type !== "row" || left.values.length !== right.values.length) return [];
  const found: Restriction[] = [];
  for (const side of ["left", "right"] as const) {
    const seen = side === "left" ? op : FLIPPED[op];
    const limit = seen && LIMITS[seen];
    if (!limit) continue;
    const subjects = (side === "left" ? left : right).values;
    const values = (side === "left" ? right : left).values;
    for (let index = 0; index < (limit.kind === "among" ? subjects.length : 1); index++) {
      const subject = view.subject(subjects[index]!);
      const value = values[index]!;
      if (subject === null || !view.known(value)) continue;
      const read = (ctx: EvalContext): Values => ({
        values: [evalExpr(value, ctx)],
        how: ctx.plan!(term, () => comparisonsOf(left, right, ctx))[index]!,
      });
      found.push({ term, whole: false, subject, side, ...limit, inclusive: true, read });
    }
  }
  return found;
}

function membershipRestrictions(term: InExpr, view: View): Restriction[] {
  const { values } = term;
  const needles = term.expr.type === "row" ? term.expr.values : [term.expr];
  const whole = term.expr.type !== "row";
  if (!(Array.isArray(values) ? values : [{ type: "subquery" as const, select: values }]).every(view.known)) return [];
  return needles.flatMap((needle, index): Restriction[] => {
    const subject = view.subject(needle);
    if (subject === null) return [];
    const read = (ctx: EvalContext): Values | null => {
      if (!Array.isArray(values)) {
        const relation = ctx.executeSelect!(values);
        return {
          values: relation.rows.map((row) => row[index]!),
          how: membershipOf(needle, relation.columns[index], ctx),
          keep: (name, make) => relation.lookup(`${name} ${index}`, make),
        };
      }
      const list: SqlValue[] = [];
      for (const value of values) {
        const item = whole ? value : value.type === "row" ? value.values[index] : undefined;
        if (!item) return null;
        list.push(evalExpr(item, ctx));
      }
      return { values: list, how: membershipOf(needle, undefined, ctx) };
    };
    return [{ term, whole, subject, side: "left", ...among, read }];
  });
}

/** What a restriction looks for now, or null when that takes a value that cannot be worked out. */
function valuesOf(restriction: Restriction, ctx: EvalContext): Values | null {
  try {
    return restriction.read(ctx);
  } catch (error) {
    // The term is still evaluated for each row. If its error is due, it is thrown there.
    if (error instanceof SqliteError) return null;
    throw error;
  }
}

/** The values of a restriction in the form a path keeps them, in order. */
interface Wants {
  values: readonly SqlValue[];
  /** Upper case. */
  collation: string;
}

function wantsOf(restriction: Restriction, ctx: EvalContext): Wants | null {
  const read = valuesOf(restriction, ctx);
  if (!read) return null;
  const { how, values, keep } = read;
  // Then rows with different stored values can equal the same one, and no key finds them all.
  if (how[restriction.side]) return null;
  const conversion = how[OTHER[restriction.side]];
  const { collation } = how;
  const make = (): Wants => {
    let forms: SqlValue[] = [];
    for (const value of values) {
      if (value === null && !restriction.nulls) continue;
      const converted = conversion ? applyAffinity(value, conversion) : value;
      forms.push(collation ? normalizeForCollation(converted, collation) : converted);
    }
    if (forms.length > 1)
      forms = [...new Map(forms.map((form) => [sqlKey(form), form])).values()].sort(compareNullsFirst);
    return { values: forms, collation: collation?.toUpperCase() ?? "BINARY" };
  };
  return keep ? keep(`wants ${conversion} ${collation}`, make) : make();
}

const sameSubject = (left: Subject, right: Subject): boolean =>
  typeof left === "number" || typeof right === "number" ? left === right : exprEquals(left, right, true);

/** A column that rows are kept in the order of. */
interface Key {
  readonly subject: Subject;
  /** Upper case. null when it makes no difference, as for the rowid. */
  readonly collation: string | null;
}

/** An order that a table has its rows in: that of its rowid or primary key, or that of one of its indexes. */
interface Layout {
  /** The key of the index, or null for the table itself. */
  readonly index: string | null;
  readonly keys: readonly Key[];
  /** The columns that decide the order: `keys`, and after them the rowid. */
  readonly order: readonly Key[];
  readonly unique: boolean;
  /** It has only the rows that these are true for. */
  readonly where: readonly Expr[];
}

/** The orders that a table has its rows in. They follow from the schema, so all statements share them. */
export const layoutsOf = ({ table, db }: TableSource, env: ExecutionEnv): readonly Layout[] =>
  env.plan(table.indexes, () => {
    const rowid: Key = { subject: ROWID, collation: null };
    const keyOf = (subject: Subject, collate: string | null | undefined): Key => ({
      subject,
      collation: (collate ?? "BINARY").toUpperCase(),
    });
    const own = table.withoutRowid
      ? table.keyColumns.map(({ offset, column }) => keyOf(offset, column.collate))
      : [rowid];
    const layouts: Layout[] = [{ index: null, keys: own, order: own, unique: true, where: [] }];
    const alias = table.integerPkColumn();
    for (const name of table.indexes) {
      const key = name.toLowerCase();
      const index = db.indexes.get(key);
      if (!index) continue;
      const keys = index.columns.map(({ expr, name, collate }) => {
        const offset = expr ? undefined : table.columnOffset(name.toLowerCase());
        if (offset !== undefined && table.columns[offset] === alias) return rowid;
        return keyOf(expr ?? offset ?? Number.NaN, collate);
      });
      layouts.push({
        index: key,
        keys,
        order: table.withoutRowid ? keys : [...keys, rowid],
        unique: index.unique,
        where: index.where ? conjunctions(index.where) : [],
      });
    }
    return layouts;
  });

/** A way to the rows of a table, and what the terms say of its keys. */
interface Path {
  readonly layout: Layout;
  /** For each key, the restrictions about it, by their index. */
  readonly restrictions: readonly (readonly number[])[];
  /** Terms that every row in it passes, as it is an index of only such rows. */
  readonly implied: readonly Expr[];
}

/** What a path is read through. */
interface Reader {
  readonly order: RowOrder;
  /** The rows by position, where each has a position of its own. */
  list?(): readonly Row[];
  rowsAt(position: number): readonly Row[];
  sizeAt(position: number): number;
  /** The rows with these values in all of the columns, or null when that takes a search. */
  exactly(values: readonly SqlValue[]): readonly Row[] | null;
}

class IndexReader implements Reader {
  constructor(
    private readonly table: Table,
    readonly order: IndexStore,
  ) {}

  rowsAt(position: number): readonly Row[] {
    return this.rows(this.order.rowidsAt(position));
  }

  sizeAt(position: number): number {
    return this.order.rowidsAt(position).length;
  }

  exactly(values: readonly SqlValue[]): readonly Row[] | null {
    return values.includes(null) ? null : this.rows(this.order.lookup(values));
  }

  private rows(rowids: readonly Rowid[]): Row[] {
    const rows: Row[] = [];
    for (const rowid of rowids) {
      const row = this.table.get(rowid);
      if (row) rows.push(row);
    }
    return rows;
  }
}

class TableReader implements Reader, RowOrder {
  readonly order = this;

  constructor(private readonly table: Table) {}

  get length(): number {
    return this.table.rowCount();
  }

  compareAt(position: number, values: readonly SqlValue[]): number {
    const { table } = this;
    const row = table.ordered()[position]!;
    if (!table.withoutRowid) return values.length === 0 ? 0 : compareNullsFirst(row.rowid, values[0]!);
    for (let index = 0; index < values.length; index++) {
      const { offset, column } = table.keyColumns[index]!;
      const value = normalizeForCollation(row.values[offset] ?? null, column.collate ?? "BINARY");
      const order = compareNullsFirst(value, values[index]!);
      if (order !== 0) return order;
    }
    return 0;
  }

  list(): readonly Row[] {
    return this.table.ordered();
  }

  rowsAt(position: number): readonly Row[] {
    return this.table.ordered().slice(position, position + 1);
  }

  sizeAt(): number {
    return 1;
  }

  exactly([value = null]: readonly SqlValue[]): readonly Row[] | null {
    if (this.table.withoutRowid) return null;
    const rowid = wholeNumber(value);
    const row = rowid === null ? undefined : this.table.get(rowid);
    return row ? [row] : [];
  }
}

/** The rowid that a value equals, or null when it is not one. */
function wholeNumber(value: SqlValue): Rowid | null {
  const number = isSqlReal(value) ? value.value : value;
  return typeof number === "bigint" || (typeof number === "number" && Number.isSafeInteger(number)) ? number : null;
}

/** Rows next to each other on a path, or rows found at once. */
type Span = readonly Row[] | { from: number; to: number };

const isRows = (span: Span): span is readonly Row[] => Array.isArray(span);

class Candidate implements Found {
  constructor(
    private readonly reader: Reader,
    private readonly spans: readonly Span[],
    readonly count: number,
    readonly applied: readonly Expr[],
    /** Which keys of the path have a single value in all of the rows. */
    readonly single: readonly boolean[],
    readonly ordered = false,
    private readonly descending = false,
  ) {}

  inOrder(descending: boolean): Candidate {
    return new Candidate(this.reader, this.spans, this.count, this.applied, this.single, true, descending);
  }

  total(): number {
    let total = 0;
    for (const span of this.spans) {
      if (isRows(span)) total += span.length;
      else for (let position = span.from; position < span.to; position++) total += this.reader.sizeAt(position);
    }
    return total;
  }

  get rows(): Iterable<Row> {
    const [span] = this.spans;
    if (this.spans.length !== 1 || this.descending) return this.walk();
    return isRows(span!) ? span : this.between(span!);
  }

  private *walk(): Generator<Row> {
    const spans = this.descending ? [...this.spans].reverse() : this.spans;
    for (const span of spans) {
      if (isRows(span)) yield* this.descending ? [...span].reverse() : span;
      else yield* this.between(span);
    }
  }

  private *between({ from, to }: { from: number; to: number }): Generator<Row> {
    const { reader, descending } = this;
    const list = reader.list?.();
    for (let count = 0; count < to - from; count++) {
      const position = descending ? to - 1 - count : from + count;
      if (list) {
        yield list[position]!;
        continue;
      }
      const rows = reader.rowsAt(position);
      if (rows.length === 1) yield rows[0]!;
      else yield* descending ? [...rows].reverse() : rows;
    }
  }
}

/** Fewer rows than this are read as they are rather than looked for by yet another way. */
const FEW = 16;

/** Finds rows of a table for the terms of a query. It is made once and asked for each row of an outer query. */
export class TableAccess {
  private readonly restrictions: readonly Restriction[];
  private readonly paths: readonly Path[];
  /** For each OR term, where to look for each of its branches. */
  private readonly alternatives: readonly { term: Expr; branches: TableAccess[] }[];
  /** By restriction, for the lookup going on. */
  private readonly wants: (Wants | null | undefined)[];
  private readonly wanted: readonly Wanted[];

  constructor(
    table: Table,
    layouts: readonly Layout[],
    terms: readonly Expr[],
    query: View,
    wanted: readonly Wanted[] = [],
  ) {
    const alias = table.columns.indexOf(table.integerPkColumn()!);
    const known = <S extends Subject | null>(subject: S): S | typeof ROWID =>
      subject === alias && alias >= 0 ? ROWID : subject;
    const view: View = { ...query, subject: (expr) => known(query.subject(expr)) };
    this.wanted = wanted.map((item) => ({ ...item, subject: known(item.subject) }));
    this.restrictions = terms.flatMap((term) => restrictionsOf(term, view));
    this.wants = this.restrictions.map(() => undefined);
    this.paths = layouts.flatMap((layout) => this.pathOf(layout, table, terms, view) ?? []);
    this.alternatives = terms.flatMap((term) => {
      if (term.type !== "binary" || term.op !== "OR") return [];
      const branches = disjunctions(term).map((branch) => new TableAccess(table, layouts, conjunctions(branch), view));
      return branches.every((branch) => branch.restricts) ? [{ term, branches }] : [];
    });
  }

  /** Whether any term can make fewer rows do. */
  get restricts(): boolean {
    return this.restrictions.length > 0 || this.alternatives.length > 0;
  }

  /** The best way to the rows, in the wanted order if that is worth it for the first `take` of them. */
  find({ table, db }: TableSource, ctx: EvalContext, take = Number.POSITIVE_INFINITY): Found {
    this.wants.fill(undefined);
    const total = table.rowCount();
    /** Absent while nothing beats reading the whole table. */
    let best: Found | null = null;
    let inOrder: Candidate | null = null;
    for (const path of this.paths) {
      const { index } = path.layout;
      const store = index === null ? null : db.indexes.get(index)?.store;
      if (store === undefined) continue;
      const reader = store ? new IndexReader(table, store) : new TableReader(table);
      let found = this.search(path, reader, best?.count ?? total, ctx);
      if (this.wanted.length > 0) {
        const candidate: Candidate = found ?? everyRow(path, reader, total);
        const descending = directionOf(path, candidate, this.wanted);
        if (descending !== null) {
          const ordered = candidate.inOrder(descending);
          if (found) found = ordered;
          if (!inOrder || ordered.count < inOrder.count) inOrder = ordered;
        }
      }
      if (found && found.count <= (best?.count ?? total)) best = found;
      if (best && best.count <= 1) return best;
    }
    if ((best?.count ?? total) > FEW) {
      const most = best?.count ?? total;
      best = this.searchAlternatives({ table, db }, most, ctx) ?? this.searchHashes(table, most, ctx) ?? best;
    }
    if (!inOrder || inOrder === best)
      return best ?? { rows: table.scan(), count: total, applied: [], ordered: false, total: () => total };
    if (!best) return inOrder;
    // Of the rows in order, about best.count / inOrder.count pass, so the first ones come this early.
    const { count } = best;
    const early = take === Number.POSITIVE_INFINITY ? inOrder.count <= 2 * count : take * inOrder.count < count * count;
    return early ? inOrder : best;
  }

  /** null for an index that is of no use to the query. */
  private pathOf(layout: Layout, table: Table, terms: readonly Expr[], view: View): Path | null {
    const implied = this.impliedBy(layout.where, terms, view, table);
    if (!implied) return null;
    const { restrictions, wanted } = this;
    const about = ({ subject }: Key): number[] =>
      restrictions.flatMap((item, index) => (sameSubject(item.subject, subject) ? [index] : []));
    const path = { layout, restrictions: layout.keys.map(about), implied };
    // One that no term or wanted order starts with can only be read whole, which the table itself is for.
    const starts = path.restrictions[0] !== undefined && path.restrictions[0].length > 0;
    return layout.index === null || implied.length > 0 || starts || wanted.length > 0 ? path : null;
  }

  /** The terms that make every row they pass one of an index of only such rows, or null when they do not. */
  private impliedBy(where: readonly Expr[], terms: readonly Expr[], view: View, table: Table): Expr[] | null {
    const implied: Expr[] = [];
    for (const condition of where) {
      const term = terms.find((item) => view.subject(item) !== null && exprEquals(item, condition, true));
      if (term) implied.push(term);
      else {
        // `x IS NOT NULL` also holds wherever x is compared with a value.
        const column =
          condition.type === "binary" && condition.op === "IS NOT" && condition.right.type === "null"
            ? condition.left
            : null;
        const offset = column?.type === "column" ? table.columnOffset(column.name.toLowerCase()) : undefined;
        if (offset === undefined || !this.restrictions.some((item) => item.subject === offset && !item.nulls))
          return null;
      }
    }
    return implied;
  }

  /** What one of the restrictions wants, if it can be found on a path with this collation. */
  private wanting(
    restrictions: readonly number[],
    collation: string | null,
    kind: Restriction["kind"],
    ctx: EvalContext,
  ): (Wants & { of: Restriction }) | null {
    for (const index of restrictions) {
      const of = this.restrictions[index]!;
      if (of.kind !== kind) continue;
      let wants = this.wants[index];
      if (wants === undefined) {
        wants = wantsOf(of, ctx);
        this.wants[index] = wants;
      }
      if (wants && (collation === null || wants.collation === collation)) return { ...wants, of };
    }
    return null;
  }

  /** The rows that a path has for the terms, or null when they do not restrict it or it takes `most` lookups. */
  private search(path: Path, reader: Reader, most: number, ctx: EvalContext): Candidate | null {
    const { layout, restrictions } = path;
    const wanting = (depth: number, kind: Restriction["kind"]) =>
      depth < layout.keys.length ? this.wanting(restrictions[depth]!, layout.keys[depth]!.collation, kind, ctx) : null;
    const applied: Expr[] = [...path.implied];
    const apply = ({ of }: { of: Restriction }): void => {
      if (of.whole && !applied.includes(of.term)) applied.push(of.term);
    };
    const single: boolean[] = [];
    let keys: SqlValue[][] = [[]];
    for (let depth = 0; depth < layout.keys.length; depth++) {
      const wants = wanting(depth, "among");
      if (!wants || (wants.values.length > 1 && keys.length * wants.values.length > most)) break;
      keys =
        wants.values.length === 1 && keys.length === 1
          ? [[...keys[0]!, wants.values[0]!]]
          : keys.flatMap((key) => wants.values.map((value) => [...key, value]));
      single.push(wants.values.length <= 1);
      apply(wants);
    }
    const depth = single.length;
    const above = wanting(depth, "above");
    const below = wanting(depth, "below");
    if (depth === 0 && !above && !below) return null;
    if (above) apply(above);
    if (below) apply(below);
    // A bound that is NULL has nothing beyond it.
    if (keys.length === 0 || above?.values.length === 0 || below?.values.length === 0)
      return new Candidate(reader, [], 0, applied, single);

    const spans: Span[] = [];
    let count = 0;
    const perKey = layout.unique ? 1 : Math.max(1, this.averageSize(reader));
    for (const key of keys) {
      const rows = depth < layout.keys.length ? null : reader.exactly(key);
      if (rows) {
        if (rows.length > 0) spans.push(rows);
        count += rows.length;
        continue;
      }
      const low = above ? [...key, above.values[0]!] : below ? [...key, null] : key;
      const from = seek(reader.order, low, above ? !above.of.inclusive : Boolean(below));
      const to = below
        ? seek(reader.order, [...key, below.values[0]!], below.of.inclusive)
        : seek(reader.order, key, true);
      if (to <= from) continue;
      spans.push({ from, to });
      count += (to - from) * perKey;
    }
    return new Candidate(reader, spans, count, applied, single);
  }

  private averageSize(reader: Reader): number {
    const { length } = reader.order;
    const sample = Math.min(length, 8);
    let total = 0;
    for (let index = 0; index < sample; index++) total += reader.sizeAt(Math.floor((index * length) / sample));
    return sample === 0 ? 0 : total / sample;
  }

  /** The rows of every branch of an OR, each found its own way. */
  private searchAlternatives(source: TableSource, most: number, ctx: EvalContext): Found | null {
    let best: Found | null = null;
    for (const { branches } of this.alternatives) {
      const found = branches.map((branch) => branch.find(source, ctx));
      const count = found.reduce((sum, item) => sum + item.count, 0);
      if (count >= (best?.count ?? most)) continue;
      let rows: Row[] | null = null;
      const read = (): Row[] => {
        rows ??= [...new Set(found.flatMap((item) => [...item.rows]))].sort((a, b) => source.table.compareRows(a, b));
        return rows;
      };
      best = {
        count,
        applied: [],
        ordered: false,
        total: () => read().length,
        get rows() {
          return read();
        },
      };
    }
    return best;
  }

  /** The rows that a hash of one column has for the terms. The table makes it on first use and keeps it. */
  private searchHashes(table: Table, most: number, ctx: EvalContext): Found | null {
    let best: Found | null = null;
    for (const [index, { subject, kind, nulls, term, whole }] of this.restrictions.entries()) {
      const column = typeof subject === "number" ? table.columns[subject] : undefined;
      if (!column || kind !== "among" || nulls || (column.generated && !column.generated.stored)) continue;
      const wants = this.wanting([index], (column.collate ?? "BINARY").toUpperCase(), "among", ctx);
      if (!wants || wants.values.length >= most) continue;
      const rows: Row[] = [];
      for (const value of wants.values) {
        const found = table.lookupEquality(column.nameLower ?? column.name.toLowerCase(), value);
        if (!found) return null;
        rows.push(...found);
      }
      if (rows.length >= (best?.count ?? most)) continue;
      if (wants.values.length > 1) rows.sort((a, b) => table.compareRows(a, b));
      best = { rows, count: rows.length, applied: whole ? [term] : [], ordered: false, total: () => rows.length };
      if (rows.length <= FEW) break;
    }
    return best;
  }
}

/** All rows of a path. */
function everyRow(path: Path, reader: Reader, total: number): Candidate {
  const { length } = reader.order;
  return new Candidate(reader, [{ from: 0, to: length }], path.implied.length > 0 ? length : total, path.implied, []);
}

/** Whether a path has its rows in the wanted order when read backwards, or null when it does not have them so. */
function directionOf({ layout }: Path, { single }: Candidate, wanted: readonly Wanted[]): boolean | null {
  let descending: boolean | null = null;
  let at = 0;
  for (const item of wanted) {
    const matches = (key: Key): boolean =>
      sameSubject(key.subject, item.subject) &&
      (key.collation === null || key.collation === (item.collation?.toUpperCase() ?? "BINARY"));
    // A column with one value in all of the rows does not take part in their order.
    if (layout.keys.some((key, index) => single[index] && matches(key))) continue;
    while (single[at]) at++;
    const key = layout.order[at++];
    if (!key || !matches(key) || item.nullsFirst === item.desc) return null;
    if (descending !== null && descending !== item.desc) return null;
    descending = item.desc;
    // No two rows have the same key, so nothing after it can matter.
    if (key.subject === ROWID || (layout.index === null && at === layout.order.length)) break;
  }
  return descending ?? false;
}

/** Finds the rowids that the terms of a query ask for. */
export class RowidAccess {
  private readonly restrictions: readonly Restriction[];

  /** `alias` is the column that is another name for the rowid, if there is one. */
  constructor(terms: readonly Expr[], view: View, alias: number | null) {
    const subject = (expr: Expr): Subject | null => {
      const about = view.subject(expr);
      return about !== null && about === alias ? ROWID : about;
    };
    this.restrictions = terms
      .flatMap((term) => restrictionsOf(term, { ...view, subject }))
      .filter((item) => item.kind === "among" && item.subject === ROWID);
  }

  get restricts(): boolean {
    return this.restrictions.length > 0;
  }

  /** In order, or null when the terms do not tell. */
  find(ctx: EvalContext): (Pick<Found, "applied"> & { rowids: Rowid[] }) | null {
    for (const restriction of this.restrictions) {
      const wants = wantsOf(restriction, ctx);
      if (!wants) continue;
      const rowids = wants.values.flatMap((value) => wholeNumber(value) ?? []);
      return { rowids, applied: restriction.whole ? [restriction.term] : [] };
    }
    return null;
  }
}

/** Finds rows of a relation, which has no index, by a hash of a column that is made when it is first needed. */
export class RelationAccess {
  private readonly restrictions: readonly Restriction[];

  constructor(terms: readonly Expr[], view: View) {
    this.restrictions = terms
      .flatMap((term) => restrictionsOf(term, view))
      .filter(({ kind, nulls, subject }) => kind === "among" && !nulls && typeof subject === "number");
  }

  get restricts(): boolean {
    return this.restrictions.length > 0;
  }

  find(relation: Relation, ctx: EvalContext): Found {
    let best: Found | null = null;
    for (const restriction of this.restrictions) {
      const { side, subject, term, whole } = restriction;
      const wants = valuesOf(restriction, ctx);
      if (!wants) continue;
      const how = [wants.how];
      const offset = subject as number;
      const buckets = relation.lookup(`${offset} ${wants.how[side]} ${wants.how.collation}`, () => {
        const made = new Map<SqlKey, Row[]>();
        for (const row of relation.all) {
          const key = comparisonKey([offset === ROWID ? row.rowid : row.values[offset]!], how, side);
          const bucket = made.get(key);
          if (bucket) bucket.push(row);
          else made.set(key, [row]);
        }
        return made;
      });
      const lookFor = (value: SqlValue): readonly Row[] => {
        const key = comparisonKey([value], how, OTHER[side]);
        return key === null ? [] : (buckets.get(key) ?? []);
      };
      const rows =
        wants.values.length === 1
          ? lookFor(wants.values[0]!)
          : [...new Set(wants.values.flatMap(lookFor))].sort((a, b) => relation.compare(a, b));
      if (best && rows.length >= best.count) continue;
      best = { rows, count: rows.length, applied: whole ? [term] : [], ordered: false, total: () => rows.length };
      if (rows.length <= FEW) break;
    }
    return (
      best ?? { rows: relation, count: relation.size, applied: [], ordered: false, total: () => relation.all.length }
    );
  }
}
