import type { Row } from "../storage/row.ts";
import type { CellInfo } from "../storage/row-shape.ts";
import type { SqlValue } from "../types/value.ts";

/** How many rows a relation is taken to have while that is not known. */
const UNKNOWN_SIZE = 1000;

/** The rows of a SELECT, view, CTE or table function while a statement runs. Its readers share them, so none may change them. */
export class Relation implements Iterable<Row> {
  private readonly lookups = new Map<string, unknown>();
  private stored: Row[] = [];
  private renamed: Relation | null = null;

  constructor(
    private readonly of: { readonly columns: readonly CellInfo[] },
    private readonly known: SqlValue[][],
    /** Adds the next row to those known, or returns false when there is none. */
    private more?: () => boolean,
  ) {}

  /** Rows that have rowids of their own. */
  static of(columns: readonly CellInfo[], rows: Row[]): Relation {
    const relation = new Relation(
      { columns },
      rows.map((row) => row.values),
    );
    relation.stored = rows;
    return relation;
  }

  /** Name of each column, and what it keeps from its expression for later comparisons. */
  get columns(): readonly CellInfo[] {
    return this.of.columns;
  }

  get rows(): readonly SqlValue[][] {
    while (this.more) if (!this.more()) this.more = undefined;
    return this.known;
  }

  /** How many rows there are, or a guess until all are known. */
  get size(): number {
    return this.more ? Math.max(this.known.length, UNKNOWN_SIZE) : this.known.length;
  }

  /** The row at `index`, with its index for a rowid. It works out no row that comes after. */
  row(index: number): Row | undefined {
    const stored = this.stored[index];
    if (stored) return stored;
    while (this.more && index >= this.known.length) if (!this.more()) this.more = undefined;
    const values = this.known[index];
    if (!values) return undefined;
    const row = { rowid: index, values };
    // Kept only while they come one after another, as a scan reads them, so the list has no holes.
    if (index === this.stored.length) this.stored.push(row);
    return row;
  }

  get all(): readonly Row[] {
    for (let index = this.stored.length; this.row(index); index++);
    return this.stored;
  }

  *[Symbol.iterator](): Generator<Row> {
    for (let index = 0, row = this.row(0); row; row = this.row(++index)) yield row;
  }

  compare(left: Row, right: Row): number {
    return left.rowid < right.rowid ? -1 : left.rowid > right.rowid ? 1 : 0;
  }

  /** The same rows under these columns. */
  as(columns: readonly CellInfo[]): Relation {
    if (columns === this.columns) return this;
    if (this.renamed?.columns !== columns) this.renamed = new Relation({ columns }, this.known, this.more);
    return this.renamed;
  }

  /** What `make` builds from the rows to find some of them by, built once for as long as they are kept. */
  lookup<T>(name: string, make: () => T): T {
    let known = this.lookups.get(name) as T | undefined;
    if (known === undefined) {
      known = make();
      this.lookups.set(name, known);
    }
    return known;
  }
}
