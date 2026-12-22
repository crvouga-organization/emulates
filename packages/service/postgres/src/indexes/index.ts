import type { Derived, Heap, Step } from "../storage/heap.ts";
import type { Datum } from "../types/value.ts";
import type { Key } from "./keys.ts";

/** What a row is found by; null leaves the row out. `C` is what working it out needs, if anything. */
export type KeyOf<C> = (row: Datum[], context: C) => Key | null;

/** The rows of a table by key: their identities, in heap order. */
export class KeyIndex<C = void> implements Derived<C> {
  readonly #keyOf: KeyOf<C>;
  #entries = new Map<Key, number | number[]>();
  /** Keys as they were worked out, for the ones a function a user may redefine takes part in. */
  readonly #keys: Map<number, Key> | null;

  constructor(keyOf: KeyOf<C>, options: { remember?: boolean } = {}) {
    this.#keyOf = keyOf;
    this.#keys = options.remember ? new Map() : null;
  }

  reach(rows: number): number {
    return Math.max(256, rows >> 1);
  }

  build(heap: Heap, context: C): void {
    for (let position = 0; position < heap.count; position++) {
      const key = this.#keyOf(heap.at(position)!, context);
      if (key !== null) this.#add(key, heap.idAt(position));
    }
  }

  follow(steps: readonly Step[], context: C): void {
    for (const { id, before, after } of steps) {
      const from = this.#keys ? (this.#keys.get(id) ?? null) : before && this.#keyOf(before, context);
      const to = after && this.#keyOf(after, context);
      if (from === to) continue;
      if (from !== null) this.#remove(from, id);
      if (to !== null) this.#add(to, id);
    }
  }

  has(key: Key): boolean {
    return this.#entries.has(key);
  }

  /** The rows with this key; the list is the caller's. */
  ids(key: Key): number[] {
    const held = this.#entries.get(key);
    return held === undefined ? [] : typeof held === "number" ? [held] : held.slice();
  }

  /** The first row with this key, other than `except`. */
  first(key: Key, except = -1): number | null {
    const held = this.#entries.get(key);
    if (held === undefined) return null;
    if (typeof held === "number") return held === except ? null : held;
    return held[0] === except ? held[1]! : held[0]!;
  }

  #add(key: Key, id: number): void {
    this.#keys?.set(id, key);
    const held = this.#entries.get(key);
    if (held === undefined) this.#entries.set(key, id);
    else if (typeof held === "number") this.#entries.set(key, held < id ? [held, id] : [id, held]);
    else if (held[held.length - 1]! < id) held.push(id);
    else held.splice(placeOf(held, id), 0, id);
  }

  #remove(key: Key, id: number): void {
    this.#keys?.delete(id);
    const held = this.#entries.get(key);
    if (held === undefined) return;
    if (typeof held === "number") {
      if (held === id) this.#entries.delete(key);
      return;
    }
    const at = placeOf(held, id);
    if (held[at] !== id) return;
    held.splice(at, 1);
    if (held.length === 1) this.#entries.set(key, held[0]!);
  }
}

/** Where `id` is, or belongs, in an ascending list. */
function placeOf(ids: readonly number[], id: number): number {
  let low = 0;
  let high = ids.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (ids[middle]! < id) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** What a row is ordered by; undefined leaves the row out. */
export type ValueOf<C> = (row: Datum[], context: C) => Datum | undefined;

/** The rows of a table in the order of a value: NULLs last, equal values in heap order. */
export class OrderIndex<C = void> implements Derived<C> {
  readonly #valueOf: ValueOf<C>;
  readonly #compare: (a: Datum, b: Datum) => number;
  #ids: number[] = [];
  #values: Datum[] = [];
  /** Values as they were worked out, for the ones a function a user may redefine takes part in. */
  readonly #held: Map<number, Datum> | null;

  /** `compare` is only given values that are not NULL. */
  constructor(valueOf: ValueOf<C>, compare: (a: Datum, b: Datum) => number, options: { remember?: boolean } = {}) {
    this.#valueOf = valueOf;
    this.#compare = compare;
    this.#held = options.remember ? new Map() : null;
  }

  reach(rows: number): number {
    return Math.max(16, rows >> 4);
  }

  build(heap: Heap, context: C): void {
    const values: Datum[] = [];
    const ids: number[] = [];
    const missing: number[] = [];
    for (let position = 0; position < heap.count; position++) {
      const value = this.#valueOf(heap.at(position)!, context);
      if (value === undefined) continue;
      const id = heap.idAt(position);
      this.#held?.set(id, value);
      if (value === null) {
        missing.push(id);
        continue;
      }
      values.push(value);
      ids.push(id);
    }
    const compare = this.#compare;
    const order = values.map((_, at) => at);
    order.sort((a, b) => compare(values[a]!, values[b]!) || a - b);
    this.#values = order.map((at) => values[at]!);
    this.#ids = order.map((at) => ids[at]!);
    for (const id of missing) {
      this.#values.push(null);
      this.#ids.push(id);
    }
  }

  follow(steps: readonly Step[], context: C): void {
    for (const { id, before, after } of steps) {
      const from = this.#held ? this.#held.get(id) : before ? this.#valueOf(before, context) : undefined;
      const to = after ? this.#valueOf(after, context) : undefined;
      if (from === to) continue;
      if (from !== undefined) {
        const at = this.#place(from, id);
        this.#ids.splice(at, 1);
        this.#values.splice(at, 1);
        this.#held?.delete(id);
      }
      if (to !== undefined) {
        const at = this.#place(to, id);
        this.#ids.splice(at, 0, id);
        this.#values.splice(at, 0, to);
        this.#held?.set(id, to);
      }
    }
  }

  get size(): number {
    return this.#ids.length;
  }

  id(place: number): number {
    return this.#ids[place]!;
  }

  value(place: number): Datum {
    return this.#values[place]!;
  }

  ids(from: number, to: number): number[] {
    return this.#ids.slice(from, to);
  }

  /** How many rows come before `value`, or with `after` before the first one that is greater. */
  rank(value: Datum, after = false): number {
    return this.#search((at) => {
      const compared = this.#order(this.#values[at]!, value);
      return compared < 0 || (after && compared === 0);
    });
  }

  #place(value: Datum, id: number): number {
    return this.#search((at) => {
      const compared = this.#order(this.#values[at]!, value);
      return compared < 0 || (compared === 0 && this.#ids[at]! < id);
    });
  }

  #order(a: Datum, b: Datum): number {
    if (a === null || b === null) return a === b ? 0 : a === null ? 1 : -1;
    return this.#compare(a, b);
  }

  /** The first place for which `before` does not hold. */
  #search(before: (at: number) => boolean): number {
    let low = 0;
    let high = this.#ids.length;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (before(middle)) low = middle + 1;
      else high = middle;
    }
    return low;
  }
}
