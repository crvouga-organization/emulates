/** Moving more items than this many times the length costs more than sorting again would. */
const MAX_MOVES = 16;

/**
 * Items in order. The first read sorts them. After that a write puts its one item in place, so the
 * next read finds them in order instead of sorting all of them again.
 */
export class SortedList<T> {
  private items: T[] | null = null;
  /** A reader or a fork holds the array, so a write leaves it as it is and changes a copy. */
  private shared = false;
  /** Items that writes moved since the last read. */
  private moves = 0;

  constructor(private readonly compare: (left: T, right: T) => number) {}

  /** The items in order, taken from `all` when they are not known yet. Do not keep the array past a write. */
  read(all: () => Iterable<T>): readonly T[] {
    this.moves = 0;
    if (!this.items) {
      const items = [...all()];
      if (items.some((item, index) => index > 0 && this.compare(items[index - 1]!, item) > 0)) items.sort(this.compare);
      this.items = items;
      this.shared = false;
    }
    return this.items;
  }

  /** {@link read}, for a reader that may still hold the array when something is written. */
  lend(all: () => Iterable<T>): readonly T[] {
    const items = this.read(all);
    this.shared = true;
    return items;
  }

  add(item: T): void {
    const items = this.writable();
    if (!items) return;
    const last = items[items.length - 1];
    if (last === undefined || this.compare(last, item) <= 0) {
      items.push(item);
      return;
    }
    const at = this.firstNotBefore(items, item);
    items.splice(at, 0, item);
    this.moved(items.length - at);
  }

  remove(item: T): void {
    const items = this.writable();
    if (!items) return;
    const at = this.find(items, item);
    if (at < 0) return;
    items.splice(at, 1);
    this.moved(items.length - at);
  }

  /** Put `after` where `before` is. */
  replace(before: T, after: T): void {
    if (this.items && this.compare(before, after) === 0) {
      const items = this.writable()!;
      const at = this.find(items, before);
      if (at >= 0) items[at] = after;
      return;
    }
    this.remove(before);
    this.add(after);
  }

  forget(): void {
    this.items = null;
    this.moves = 0;
  }

  /** A list that goes its own way from here, without copying anything until one of the two is written. */
  fork(compare: (left: T, right: T) => number): SortedList<T> {
    const copy = new SortedList<T>(compare);
    copy.items = this.items;
    copy.shared = this.shared = true;
    return copy;
  }

  private writable(): T[] | null {
    if (this.items && this.shared) {
      this.items = this.items.slice();
      this.shared = false;
    }
    return this.items;
  }

  private moved(count: number): void {
    this.moves += count;
    if (this.items && this.moves > MAX_MOVES * (this.items.length + MAX_MOVES)) this.forget();
  }

  private firstNotBefore(items: readonly T[], item: T): number {
    let low = 0;
    let high = items.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (this.compare(items[middle]!, item) < 0) low = middle + 1;
      else high = middle;
    }
    return low;
  }

  private find(items: readonly T[], item: T): number {
    for (let at = this.firstNotBefore(items, item); at < items.length; at++) {
      if (items[at] === item) return at;
      if (this.compare(items[at]!, item) !== 0) break;
    }
    this.forget();
    return -1;
  }
}
