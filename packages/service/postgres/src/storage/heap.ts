import { ForkMap } from "@crvouga/emulates-core";
import type { Datum } from "../types/value.ts";

type Row = Datum[];

/**
 * One change to the rows of a table: a row added (`before` is null), replaced, or removed (`after` is
 * null). A version of a table is named by its last change, and versions that descend from one another
 * share the changes they have in common, so the way from one version to another is known without
 * comparing their rows.
 */
export interface Change {
  /** the change before this one; null where the history starts */
  previous: Change | null;
  /** how many changes led here since the history started */
  readonly depth: number;
  readonly id: number;
  readonly before: Row | null;
  readonly after: Row | null;
}

/** What a step from one version to another does to one row. */
export interface Step {
  readonly id: number;
  readonly before: Row | null;
  readonly after: Row | null;
}

const start = (): Change => ({ previous: null, depth: 0, id: -1, before: null, after: null });

/**
 * The steps from version `from` to version `to`: what `from` did since they parted is undone, then what
 * `to` did is redone. Null when they share no history, or when there are more than `limit` steps.
 */
export function stepsBetween(from: Change, to: Change, limit = Number.POSITIVE_INFINITY): Path | null {
  if (from === to) return { undone: 0, steps: [] };
  const steps: Step[] = [];
  const redo: Step[] = [];
  let a: Change = from;
  let b: Change = to;
  while (a !== b) {
    if (steps.length + redo.length >= limit) return null;
    const undoing = a.depth > b.depth || (a.depth === b.depth && a.previous !== null);
    if (undoing) {
      if (!a.previous) return null;
      steps.push({ id: a.id, before: a.after, after: a.before });
      a = a.previous;
    } else {
      if (!b.previous) return null;
      redo.push(b);
      b = b.previous;
    }
  }
  const undone = steps.length;
  for (let i = redo.length - 1; i >= 0; i--) steps.push(redo[i]!);
  return { undone, steps };
}

export interface Path {
  /** how many of the steps, the first ones, take changes back */
  undone: number;
  steps: Step[];
}

/**
 * Something worked out from the rows of a table that can follow them from version to version. `C` is what
 * working it out needs from whoever asks, if anything: it is passed along and never kept.
 */
export interface Derived<C = void> {
  /** the most steps worth following in a table of `rows` rows; beyond it, building anew is cheaper */
  reach(rows: number): number;
  build(heap: Heap, context: C): void;
  follow(steps: readonly Step[], context: C): void;
}

interface Held {
  /** null while it is being brought up to date */
  version: Change | null;
  readonly derived: Derived<any>;
}

/** Kept for one definition at a time: versions far apart that are read in turns each get their own. */
const COPIES = 3;
const DEFINITIONS = 24;
/** Taking back more changes than this is left to another copy, as someone may still read the version left. */
const TURN_BACK = 32;

/**
 * The indexes worked out from a table's rows, shared by the versions of the table. An index remembers
 * the version it reflects and catches up with the one being read, forwards or backwards, when it is
 * asked for. Nothing has to maintain it: a write, a rollback, a snapshot opened again or a referential
 * action on another table cannot leave it out of date.
 */
class DerivedSet {
  readonly #definitions = new Map<string, { copies: Held[]; used: number }>();
  #uses = 0;

  get<C, D extends Derived<C>>(name: string, heap: Heap, version: Change, create: () => D, context: C): D {
    let definition = this.#definitions.get(name);
    if (!definition) {
      if (this.#definitions.size >= DEFINITIONS) this.#forgetLeastUsed();
      definition = { copies: [], used: 0 };
      this.#definitions.set(name, definition);
    }
    definition.used = ++this.#uses;
    const { copies } = definition;
    const last = copies[copies.length - 1];
    if (last && last.version === version) return last.derived as D;
    // The last one used is the likeliest; the others only matter when they are closer.
    let nearest: { held: Held; path: Path } | null = null;
    for (let i = copies.length - 1; i >= 0; i--) {
      const held = copies[i]!;
      if (held.version === null) continue;
      if (held.version === version) return this.#use(copies, held) as D;
      const path = stepsBetween(held.version, version, nearest?.path.steps.length ?? held.derived.reach(heap.count));
      if (path) nearest = { held, path };
    }
    if (nearest && (nearest.path.undone <= TURN_BACK || copies.length >= COPIES)) {
      const { held, path } = nearest;
      this.#update(copies, held, version, () => held.derived.follow(path.steps, context));
      return this.#use(copies, held) as D;
    }
    const held: Held = { version: null, derived: create() };
    this.#update(copies, held, version, () => held.derived.build(heap, context));
    copies.push(held);
    if (copies.length > COPIES) copies.shift();
    return held.derived as D;
  }

  #use(copies: Held[], held: Held): Held["derived"] {
    copies.splice(copies.indexOf(held), 1);
    copies.push(held);
    return held.derived;
  }

  /** Working out a key may run a user's function, which may fail or read this very index. */
  #update(copies: Held[], held: Held, version: Change, work: () => void): void {
    held.version = null;
    try {
      work();
    } catch (error) {
      const at = copies.indexOf(held);
      if (at >= 0) copies.splice(at, 1);
      throw error;
    }
    held.version = version;
  }

  /** The history before `version` is forgotten: `next` names the same rows. */
  renamed(version: Change, next: Change): void {
    for (const { copies } of this.#definitions.values()) {
      for (const held of copies) if (held.version === version) held.version = next;
    }
  }

  #forgetLeastUsed(): void {
    let oldest: [string, number] | null = null;
    for (const [name, { used }] of this.#definitions) if (!oldest || used < oldest[1]) oldest = [name, used];
    if (oldest) this.#definitions.delete(oldest[0]);
  }
}

/** Rows and their identities, possibly read by several versions of a table. */
interface Store {
  rows: Row[];
  /** ascending; null while every row's identity is its position */
  ids: number[] | null;
  /** the array was handed out for reading: it stays as it is */
  lent: boolean;
}

/** From this many rows on, a version that replaces a few rows notes them instead of copying the array. */
const PATCH_ROWS = 4096;
/** Changes remembered at least; a large table remembers a quarter of its rows. */
const MIN_HISTORY = 1024;

/**
 * The rows of one version of a table, in heap order. A {@link fork} costs nothing: the versions share
 * their rows until one of them changes, and what it changes is remembered as a list of {@link Change}s.
 *
 * Every row has an identity that stays with it while it is replaced and while others are removed, and
 * that is never given again; positions, which are what `ctid` shows, close up when a row is removed.
 */
export class Heap {
  #store: Store;
  #count: number;
  /** whether no other version reads `#store`, so that its entries may be replaced */
  #owned: boolean;
  /** rows replaced in this version by position, while the array is shared */
  #patches: ForkMap<number, Row> | null = null;
  #nextId: number;
  /** null once the array of rows is in foreign hands: anything may have changed */
  #version: Change | null;
  #derived: DerivedSet;

  constructor(rows: Row[] | Heap = []) {
    if (rows instanceof Heap) {
      this.#store = rows.#store;
      this.#count = rows.#count;
      this.#owned = rows.#owned = false;
      this.#patches = rows.#patches?.fork() ?? null;
      this.#nextId = rows.#nextId;
      this.#version = rows.#version;
      this.#derived = rows.#derived;
      return;
    }
    this.#store = { rows, ids: null, lent: false };
    this.#count = rows.length;
    this.#nextId = rows.length;
    this.#owned = true;
    this.#version = start();
    this.#derived = new DerivedSet();
  }

  get count(): number {
    return this.#exposed() ? this.#store.rows.length : this.#count;
  }

  /** This version's place in the history; null when it has none. */
  get version(): Change | null {
    return this.#version;
  }

  at(position: number): Row | undefined {
    if (this.#patches) {
      const row = this.#patches.get(position);
      if (row) return row;
    }
    return position < this.#count || this.#version === null ? this.#store.rows[position] : undefined;
  }

  idAt(position: number): number {
    return this.#store.ids ? this.#store.ids[position]! : position;
  }

  /** The position of the row with this identity, or -1 when it is gone. */
  positionOf(id: number): number {
    const ids = this.#store.ids;
    if (!ids) return id < this.count ? id : -1;
    let low = 0;
    let high = this.#count;
    while (low < high) {
      const middle = (low + high) >>> 1;
      if (ids[middle]! < id) low = middle + 1;
      else high = middle;
    }
    return low < this.#count && ids[low] === id ? low : -1;
  }

  /** The rows as an array that no later change to the table touches. */
  toArray(): readonly Row[] {
    if (this.#patches || this.#store.rows.length !== this.count) this.#detach();
    this.#store.lent = true;
    return this.#store.rows;
  }

  fork(): Heap {
    return new Heap(this.#exposed() ? this.#store.rows.slice() : this);
  }

  append(row: Row): number {
    const position = this.count;
    const id = this.#exposed() ? position : this.#nextId++;
    const { rows, lent } = this.#store;
    // Adding at the end of a shared array is safe: the other versions stop reading before it.
    if (!this.#exposed() && (lent || rows.length !== this.#count)) this.#detach();
    this.#store.rows.push(row);
    this.#store.ids?.push(id);
    this.#count = position + 1;
    this.#record(id, null, row);
    return position;
  }

  replace(position: number, row: Row): void {
    const before = this.at(position) ?? null;
    if (this.#patches || (!this.#writable() && this.#count >= PATCH_ROWS)) {
      this.#patches ??= new ForkMap();
      this.#patches.set(position, row);
      if (this.#patches.size > Math.max(64, this.#count >> 5)) this.#detach();
    } else {
      if (!this.#writable()) this.#detach();
      this.#store.rows[position] = row;
    }
    this.#record(this.idAt(position), before, row);
  }

  remove(position: number): void {
    const row = this.at(position)!;
    const id = this.idAt(position);
    if (this.#patches || !this.#writable()) this.#detach();
    if (!this.#exposed()) this.#identify().splice(position, 1);
    this.#store.rows.splice(position, 1);
    this.#count--;
    this.#record(id, row, null);
  }

  /** Remove the rows at `positions` (ascending) in one pass over the table. */
  removeAll(positions: readonly number[]): void {
    if (positions.length <= 4 || this.#exposed()) {
      for (let i = positions.length - 1; i >= 0; i--) this.remove(positions[i]!);
      return;
    }
    const rows: Row[] = [];
    const ids: number[] = [];
    const removed: Step[] = [];
    let next = 0;
    for (let position = 0; position < this.#count; position++) {
      const row = this.at(position)!;
      const id = this.idAt(position);
      if (position === positions[next]) {
        next++;
        removed.push({ id, before: row, after: null });
      } else {
        rows.push(row);
        ids.push(id);
      }
    }
    this.#store = { rows, ids, lent: false };
    this.#patches = null;
    this.#owned = true;
    this.#count = rows.length;
    for (const { id, before } of removed) this.#record(id, before, null);
  }

  /**
   * The array of rows, to be changed in place by its caller. What was known about the rows is forgotten
   * now, and has to be again ({@link forget}) after changes that follow any other use of the table.
   */
  rewrite(): Row[] {
    if (!this.#exposed() && (this.#patches || !this.#writable() || this.#store.rows.length !== this.#count)) {
      this.#detach();
    }
    this.forget();
    return this.#store.rows;
  }

  /** Start a new history: the rows were changed in some other way than one by one. */
  forget(): void {
    if (this.#exposed()) return;
    this.#store.ids = null;
    this.#count = this.#nextId = this.#store.rows.length;
    this.#version = start();
    this.#derived = new DerivedSet();
  }

  /** The array of rows for someone who may keep it and change it at any time. */
  expose(): Row[] {
    if (!this.#exposed()) {
      this.rewrite();
      this.#version = null;
    }
    return this.#store.rows;
  }

  /** Something worked out from the rows, up to date with this version. */
  derive<C, D extends Derived<C>>(name: string, create: () => D, context: C): D {
    if (this.#version !== null) return this.#derived.get(name, this, this.#version, create, context);
    const derived = create();
    derived.build(this, context);
    return derived;
  }

  forgetDerived(): void {
    this.#derived = new DerivedSet();
  }

  #exposed(): boolean {
    return this.#version === null;
  }

  #writable(): boolean {
    return this.#exposed() || (this.#owned && !this.#store.lent);
  }

  /** Give this version arrays of its own. */
  #detach(): void {
    const { rows, ids } = this.#store;
    const own = rows.slice(0, this.#count);
    if (this.#patches) for (const [position, row] of this.#patches) own[position] = row;
    this.#store = { rows: own, ids: ids?.slice(0, this.#count) ?? null, lent: false };
    this.#patches = null;
    this.#owned = true;
  }

  #identify(): number[] {
    this.#store.ids ??= Array.from(this.#store.rows, (_, position) => position);
    return this.#store.ids;
  }

  #record(id: number, before: Row | null, after: Row | null): void {
    const previous = this.#version;
    if (previous === null) return;
    const change: Change = { previous, depth: previous.depth + 1, id, before, after };
    this.#version = change;
    if (change.depth <= Math.max(MIN_HISTORY, this.#count >> 2)) return;
    // Forget the way here, so that rows replaced long ago can be freed.
    const fresh = start();
    this.#derived.renamed(change, fresh);
    this.#version = fresh;
  }
}
