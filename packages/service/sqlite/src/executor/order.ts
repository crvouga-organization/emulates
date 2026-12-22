import type { OrderByItem } from "../ast/nodes.ts";
import { normalizeForCollation } from "../types/collation.ts";
import { compareSql, type SqlValue } from "../types/value.ts";

/** How one value of a sort key orders rows. */
export interface SortTerm {
  desc: boolean;
  nullsFirst: boolean;
  /** Absent for BINARY. */
  collation?: string | null;
}

export function sortTerm(item: Pick<OrderByItem, "dir" | "nulls">, collation: string | null = null): SortTerm {
  const desc = item.dir === "DESC";
  return {
    desc,
    nullsFirst: item.nulls ? item.nulls === "FIRST" : !desc,
    collation: collation && collation.toUpperCase() !== "BINARY" ? collation : null,
  };
}

/** The values rows are sorted by, in the form their collations compare. */
export function sortKey(values: SqlValue[], terms: readonly SortTerm[]): SqlValue[] {
  for (let index = 0; index < terms.length; index++) {
    const { collation } = terms[index]!;
    if (collation) values[index] = normalizeForCollation(values[index]!, collation);
  }
  return values;
}

/** The order of two values, NULL first. */
export function compareNullsFirst(left: SqlValue, right: SqlValue): number {
  if (typeof left === "number" && typeof right === "number") return left < right ? -1 : left > right ? 1 : 0;
  if (left === null || right === null) return left === right ? 0 : left === null ? -1 : 1;
  return compareSql(left, right) ?? 0;
}

export function compareSortKeys(
  left: readonly SqlValue[],
  right: readonly SqlValue[],
  terms: readonly SortTerm[],
): number {
  for (let index = 0; index < terms.length; index++) {
    const { desc, nullsFirst } = terms[index]!;
    const a = left[index]!;
    const b = right[index]!;
    if (a === null || b === null) {
      if (a !== b) return (a === null) === nullsFirst ? -1 : 1;
      continue;
    }
    const order = compareNullsFirst(a, b);
    if (order !== 0) return desc ? -order : order;
  }
  return 0;
}

/** Few enough items to keep that putting each in its place beats sorting all of them. */
const FEW = 256;

/** The first `take` of the items it is given, in the order of their keys. Those with equal keys keep the order they came in. */
export class Sorter<T extends { readonly key: readonly SqlValue[] }> {
  private readonly items: T[] = [];

  constructor(
    private readonly terms: readonly SortTerm[],
    private readonly take = Number.POSITIVE_INFINITY,
  ) {}

  /** Whether an item with this key may be among the first, so that no other has to be made. */
  wants(key: readonly SqlValue[]): boolean {
    const last = this.items[this.take - 1];
    if (this.take > FEW || (!last && this.take > 0)) return true;
    return last !== undefined && compareSortKeys(key, last.key, this.terms) < 0;
  }

  add(item: T): void {
    const { items, take, terms } = this;
    if (take > FEW) {
      items.push(item);
      return;
    }
    let low = 0;
    let high = items.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (compareSortKeys(items[middle]!.key, item.key, terms) <= 0) low = middle + 1;
      else high = middle;
    }
    items.splice(low, 0, item);
    if (items.length > take) items.pop();
  }

  sorted(): T[] {
    const { items, take, terms } = this;
    if (take <= FEW) return items;
    return items.sort((left, right) => compareSortKeys(left.key, right.key, terms)).slice(0, take);
  }
}
