/** Sorted views of unordered collections: sorted sets by score, pending stream entries by id. */

/** The first index at which `test` holds, where it holds for every later item too. */
export function firstIndex<T>(items: readonly T[], test: (item: T) => boolean): number {
  let low = 0
  let high = items.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (test(items[middle] as T)) high = middle
    else low = middle + 1
  }
  return low
}

/** Changes after which keeping the order up to date has cost as much as sorting again. */
const CHANGES_KEPT = 2000

/**
 * The items of a collection in order. Nothing is sorted before the first read. From then on each
 * change is put in its place, until so many come without a read that sorting again is cheaper:
 * loading a large collection stays as fast as without an order.
 */
export class Ordered<T> {
  private items: T[] | undefined
  private changes = 0

  constructor(
    private readonly compare: (a: T, b: T) => number,
    private readonly all: () => Iterable<T>,
  ) {}

  /** Every item in order. The array is the live one: copy it before changing it. */
  read(): readonly T[] {
    this.changes = 0
    this.items ??= [...this.all()].sort(this.compare)
    return this.items
  }

  /** Where `item` is, or where it belongs. */
  position(item: T): number {
    return this.placeIn(this.read(), item)
  }

  /** The collection got `item`. */
  added(item: T): void {
    const items = this.kept()
    items?.splice(this.placeIn(items, item), 0, item)
  }

  /** The collection lost `item`. */
  removed(item: T): void {
    const items = this.kept()
    items?.splice(this.placeIn(items, item), 1)
  }

  private placeIn(items: readonly T[], item: T): number {
    return firstIndex(items, (other) => this.compare(other, item) >= 0)
  }

  /** The order to change along with the collection, unless there is none or it is given up. */
  private kept(): T[] | undefined {
    if (this.items !== undefined && ++this.changes > CHANGES_KEPT) this.items = undefined
    return this.items
  }
}
