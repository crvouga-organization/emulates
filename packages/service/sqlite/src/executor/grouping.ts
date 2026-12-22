import type { Expr } from "../ast/nodes.ts";
import { collationOf } from "../expressions/comparison.ts";
import { evalExpr } from "../expressions/eval.ts";
import { type SqlKey, sqlRowKey } from "../types/key.ts";
import type { SqlValue } from "../types/value.ts";
import type { Aggregate, Gathering } from "./aggregate.ts";
import type { RowContext } from "./env.ts";
import type { Reading, WantedOrder } from "./join.ts";
import { compareSortKeys, type SortTerm, sortKey, sortTerm } from "./order.ts";
import type { ScopeRow } from "./rows.ts";

/** A row of a query that is looked at again later: where its columns are, and what was worked out for it. */
export interface Item {
  /** null when no row of FROM is behind it. */
  readonly row: ScopeRow | null;
  /** What its aggregate functions gave, followed by its window functions. */
  readonly computed: SqlValue[];
}

interface Group {
  key: SqlValue[];
  row: ScopeRow | null;
  gatherings: Gathering[];
}

const keep = ({ row }: RowContext): ScopeRow | null => row?.keep() ?? null;

/** GROUP BY and the aggregate functions of a query, which make one row of many. */
export class Grouping {
  /** An order of the rows in which the first one is enough. */
  readonly wanted: WantedOrder;
  /** Only the number of rows matters. */
  private readonly counts: boolean;
  private readonly terms: readonly SortTerm[];

  constructor(
    private readonly by: readonly Expr[],
    private readonly aggregates: readonly Aggregate[],
    /** Whether the query also reads columns beside its aggregate functions, which come from one row of a group. */
    bare: boolean,
    ctx: RowContext,
  ) {
    const plain = by.length === 0 && !bare;
    this.terms = by.map((expr) => sortTerm({ dir: "ASC", nulls: null }, collationOf(expr, ctx)));
    this.counts = plain && aggregates.every((aggregate) => aggregate.countsRows);
    const order = plain && aggregates.length === 1 ? aggregates[0]!.order : null;
    this.wanted = order ? [order] : [];
  }

  /** A row for each group, in the order of GROUP BY. Without that all rows are one group, even if there are none. */
  read(reading: Reading, ctx: RowContext): Item[] {
    const { by, aggregates, terms } = this;
    const total = this.counts ? reading.total() : null;
    if (total !== null) return [{ row: null, computed: aggregates.map(() => total) }];
    const first = this.wanted.length > 0 && reading.ordered;
    const groups = new Map<SqlKey, Group>();
    let group: Group | undefined;
    reading.each(() => {
      if (by.length > 0 || !group) group = this.groupOf(ctx, groups);
      let better = false;
      for (let index = 0; index < aggregates.length; index++) {
        const aggregate = aggregates[index]!;
        const input = aggregate.input(ctx);
        const found = input !== null && group.gatherings[index]!.add(input);
        // When there are several calls of min() and max(), the last one decides which row columns are from.
        if (aggregate.extreme) better = found;
      }
      if (better) group.row = keep(ctx);
      return first;
    });
    if (groups.size === 0 && by.length === 0)
      return [{ row: null, computed: aggregates.map((aggregate) => aggregate.start().value()) }];
    return [...groups.values()]
      .sort((left, right) => compareSortKeys(left.key, right.key, terms))
      .map(({ row, gatherings }) => ({ row, computed: gatherings.map((gathering) => gathering.value()) }));
  }

  /** The group of the row in the context, begun if it is the first one in it. */
  private groupOf(ctx: RowContext, groups: Map<SqlKey, Group>): Group {
    const key = sortKey(
      this.by.map((expr) => evalExpr(expr, ctx)),
      this.terms,
    );
    const id = sqlRowKey(key);
    let group = groups.get(id);
    if (!group) {
      group = { key, row: keep(ctx), gatherings: this.aggregates.map((aggregate) => aggregate.start()) };
      groups.set(id, group);
    }
    return group;
  }
}
