import type { Expr } from "../ast/nodes.ts";
import { evalExpr } from "../expressions/eval.ts";
import { normalizeForCollation } from "../types/collation.ts";
import { type SqlKey, sqlRowKey } from "../types/key.ts";
import type { SqlValue } from "../types/value.ts";
import type { RowContext } from "./env.ts";
import type { Item } from "./grouping.ts";
import { Sorter, type SortTerm, sortKey } from "./order.ts";

/** A term of ORDER BY. */
export interface Sort {
  expr: Expr;
  term: SortTerm;
  /** The result column that it is, or -1. */
  output: number;
}

/** What a query makes of each of its rows. */
export interface Projection {
  outputs: readonly Expr[];
  sorts: readonly Sort[];
  /** With DISTINCT, the collation that each result column is compared by. */
  distinct: readonly (string | null | undefined)[] | null;
  /** The values have to be worked out while the rows are read, not only for the rows that are left in the end. */
  eager: boolean;
}

/** The row that the expressions of a query read, and what its aggregate and window functions gave for it. */
export class Cursor {
  private computed: SqlValue[] = [];

  constructor(
    readonly ctx: RowContext,
    /** By aggregate and window function, its place in {@link Item.computed}. */
    slots: ReadonlyMap<Expr, number>,
  ) {
    if (slots.size === 0) return;
    ctx.computed = {
      get: (expr) => {
        const slot = slots.get(expr);
        return slot === undefined ? undefined : this.computed[slot];
      },
    };
  }

  show({ row, computed }: Item): void {
    this.ctx.row = row;
    this.computed = computed;
  }

  keep(): Item {
    return { row: this.ctx.row?.keep() ?? null, computed: this.computed };
  }
}

interface Waiting {
  readonly key: SqlValue[];
  readonly values: SqlValue[] | null;
  readonly item: Item | null;
}

/** Takes the rows of a query one by one, and makes its result of them. */
export class Results {
  private readonly rows: SqlValue[][] = [];
  private readonly seen: Set<SqlKey> | null;
  private readonly sorter: Sorter<Waiting> | null;
  private readonly terms: readonly SortTerm[];
  private skipped = 0;

  constructor(
    private readonly projection: Projection,
    private readonly cursor: Cursor,
    private readonly skip: number,
    private readonly take: number,
    /** The rows come in the order of ORDER BY. */
    ordered: boolean,
  ) {
    const { sorts, distinct } = projection;
    this.terms = sorts.map((sort) => sort.term);
    this.seen = distinct && new Set();
    this.sorter = ordered || sorts.length === 0 ? null : new Sorter(this.terms, skip + take);
  }

  /** Add the row that the cursor shows. Returns true when no other can change the result. */
  add(): boolean {
    const { sorter, projection, cursor } = this;
    if (!sorter && !this.seen && this.skipped < this.skip) {
      this.skipped++;
      return false;
    }
    const values = !sorter || projection.eager ? this.project() : null;
    if (this.seen && this.repeats(values!, this.seen)) return false;
    if (!sorter) {
      if (this.skipped < this.skip) this.skipped++;
      else this.rows.push(values!);
      return this.rows.length >= this.take;
    }
    const key = sortKey(
      projection.sorts.map(({ expr, output }) =>
        values && output >= 0 ? values[output]! : evalExpr(expr, cursor.ctx),
      ),
      this.terms,
    );
    if (sorter.wants(key)) sorter.add({ key, values, item: values ? null : cursor.keep() });
    return false;
  }

  finish(): SqlValue[][] {
    if (!this.sorter) return this.rows;
    return this.sorter
      .sorted()
      .slice(this.skip)
      .map(({ key, values, item }) => {
        if (values) return values;
        this.cursor.show(item!);
        return this.project(key);
      });
  }

  /** The result columns of the row that the cursor shows. What it was sorted by need not be worked out again. */
  private project(key?: readonly SqlValue[]): SqlValue[] {
    const { outputs, sorts } = this.projection;
    const { ctx } = this.cursor;
    if (!key) return outputs.map((expr) => evalExpr(expr, ctx));
    return outputs.map((expr, output) => {
      const known = sorts.findIndex((sort) => sort.output === output && !sort.term.collation);
      return known < 0 ? evalExpr(expr, ctx) : key[known]!;
    });
  }

  private repeats(values: readonly SqlValue[], seen: Set<SqlKey>): boolean {
    const collations = this.projection.distinct!;
    const key = sqlRowKey(
      values.map((value, index) => {
        const collation = collations[index];
        return collation ? normalizeForCollation(value, collation) : value;
      }),
    );
    if (seen.has(key)) return true;
    seen.add(key);
    return false;
  }
}
