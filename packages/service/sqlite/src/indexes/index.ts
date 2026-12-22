import { ForkMap } from "@crvouga/emulates-core";
import { SqliteError } from "../errors/index.ts";
import { compareNullsFirst } from "../executor/order.ts";
import { compareRowids, type Rowid } from "../storage/row.ts";
import { addRowid, hasRowid, type RowOrder, removeRowid, seek } from "../storage/row-order.ts";
import { SortedList } from "../storage/sorted-list.ts";
import { type SqlKey, sqlRowKey } from "../types/key.ts";
import { isSqlJsonText, isSqlReal, type SqlValue } from "../types/value.ts";

/** One key of an index and the rows that have it, by rowid. */
interface IndexEntry {
  readonly values: readonly SqlValue[];
  readonly rowids: Rowid[];
  /** The store that may change `rowids` in place. */
  readonly owner: object;
}

type EntryMap = Map<Exclude<SqlKey, null>, IndexEntry>;

/** Text never has this key: see `sqlKey`. */
const NULL_KEY = "\0n";
const keyOf = (values: readonly SqlValue[]): Exclude<SqlKey, null> => sqlRowKey(values) ?? NULL_KEY;

/** Forking a map larger than this shares its pages instead of copying it. */
const FORK_SIZE = 4096;

function compareEntries(left: IndexEntry, right: IndexEntry): number {
  for (let index = 0; index < left.values.length && index < right.values.length; index++) {
    const order = compareNullsFirst(left.values[index]!, right.values[index]!);
    if (order !== 0) return order;
  }
  return left.values.length - right.values.length;
}

export class IndexStore implements RowOrder {
  readonly name: string;
  private entries: EntryMap = new Map();
  private sorted = new SortedList<IndexEntry>(compareEntries);
  /** Entries made since the last fork carry it. Another store may hold all others. */
  private owner = {};
  private mapShared = false;
  frozen = false;

  constructor(name = "index", entries: Iterable<{ values: readonly SqlValue[]; rowids: readonly Rowid[] }> = []) {
    this.name = name;
    for (const { values, rowids } of entries) {
      const key = keyOf(values);
      const same = this.entries.get(key);
      const all = [...(same?.rowids ?? []), ...rowids].sort(compareRowids);
      this.entries.set(key, { values: same?.values ?? values, rowids: all, owner: this.owner });
    }
  }

  checkUnique(values: readonly SqlValue[], rowid?: Rowid): void {
    // SQLite treats NULLs as distinct for UNIQUE; skip conflict checks.
    const conflict = this.lookup(values).some((id) => rowid === undefined || compareRowids(id, rowid) !== 0);
    if (conflict)
      throw new SqliteError(`UNIQUE constraint failed: ${this.name}`, "constraint_unique", "SQLITE_CONSTRAINT_UNIQUE");
  }

  insert(values: readonly SqlValue[], rowid: Rowid, unique = true): void {
    this.assertMutable();
    if (unique) this.checkUnique(values, rowid);
    const key = keyOf(values);
    const entry = this.entries.get(key);
    if (!entry) {
      const created = { values: [...values], rowids: [rowid], owner: this.owner };
      this.entries.set(key, created);
      this.sorted.add(created);
    } else if (!hasRowid(entry.rowids, rowid)) addRowid(this.writable(key, entry).rowids, rowid);
  }

  /** The rows with exactly this key, by rowid. SQL `=` never matches NULL. */
  lookup(values: readonly SqlValue[]): readonly Rowid[] {
    return values.includes(null) ? [] : (this.entries.get(keyOf(values))?.rowids ?? []);
  }

  /** The rows whose key starts with these values: INDEX(a,b) used for WHERE a = ?. */
  lookupPrefix(values: readonly SqlValue[]): readonly Rowid[] {
    if (values.length === 0 || values.includes(null)) return [];
    const rowids: Rowid[] = [];
    for (let position = seek(this, values), end = seek(this, values, true); position < end; position++)
      rowids.push(...this.rowidsAt(position));
    return rowids;
  }

  /** How many keys there are. */
  get length(): number {
    return this.entries.size;
  }

  compareAt(position: number, values: readonly SqlValue[]): number {
    const entry = this.ordered()[position]!;
    for (let index = 0; index < values.length; index++) {
      const order = compareNullsFirst(entry.values[index] ?? null, values[index]!);
      if (order !== 0) return order;
    }
    return 0;
  }

  /** The rows with the key at `position` in key order, by rowid. */
  rowidsAt(position: number): readonly Rowid[] {
    return this.ordered()[position]!.rowids;
  }

  remove(values: readonly SqlValue[], rowid?: Rowid): boolean {
    this.assertMutable();
    const key = keyOf(values);
    const entry = this.entries.get(key);
    if (!entry || (rowid !== undefined && !hasRowid(entry.rowids, rowid))) return false;
    if (rowid === undefined || entry.rowids.length === 1) {
      this.entries.delete(key);
      this.sorted.remove(entry);
    } else removeRowid(this.writable(key, entry).rowids, rowid);
    return true;
  }

  /** Take all keys away at once. What it returns puts them back. */
  clear(): () => void {
    this.assertMutable();
    const { entries, sorted } = this;
    this.entries = new Map();
    this.sorted = new SortedList<IndexEntry>(compareEntries);
    return () => {
      this.entries = entries;
      this.sorted = sorted;
    };
  }

  clone(name = this.name): IndexStore {
    const copy = new IndexStore(name);
    if (this.entries.size >= FORK_SIZE && !(this.entries instanceof ForkMap)) this.entries = new ForkMap(this.entries);
    copy.entries = this.entries instanceof ForkMap ? this.entries.fork() : this.entries;
    copy.mapShared = this.mapShared = true;
    copy.sorted = this.sorted.fork(compareEntries);
    // From here on either side copies an entry before it changes the rows in it.
    this.owner = {};
    return copy;
  }

  freeze(): void {
    this.frozen = true;
  }

  /** The entries in the order snapshots keep them, which is that of their serialized keys. */
  snapshotEntries(): Array<{ key: string; rowids: Rowid[]; values: SqlValue[] }> {
    return [...this.entries.values()]
      .map(({ values, rowids }) => ({ key: serializeIndexEntry(values), rowids: [...rowids], values: [...values] }))
      .sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  }

  get size(): number {
    return this.entries.size;
  }

  private ordered(): readonly IndexEntry[] {
    return this.sorted.read(() => this.entries.values());
  }

  private assertMutable(): void {
    if (this.frozen) throw new SqliteError("internal: cannot mutate a frozen index", "other");
    if (!this.mapShared) return;
    // A large map copies only the pages that change. A small one is faster to copy whole.
    if (!(this.entries instanceof ForkMap)) this.entries = new Map(this.entries);
    this.mapShared = false;
  }

  private writable(key: Exclude<SqlKey, null>, entry: IndexEntry): IndexEntry {
    if (entry.owner === this.owner) return entry;
    const copy = { values: entry.values, rowids: [...entry.rowids], owner: this.owner };
    this.entries.set(key, copy);
    this.sorted.replace(entry, copy);
    return copy;
  }
}

/** A stable text form of a key, for the order of snapshots. Its NULL has a tag of its own. */
export function serializeIndexEntry(values: readonly SqlValue[]): string {
  return values
    .map((value) => {
      const part = value === null ? NULL_PART : serializeValue(value);
      return `${part.length}:${part}`;
    })
    .join("|");
}

/** Dedicated tag; non-NULL encodings stay `t:` / `n:` / `f:` / `b:` (SQLM v3 compatible). */
const NULL_PART = "z";

function serializeValue(value: Exclude<SqlValue, null>): string {
  if (isSqlReal(value)) {
    const n = value.value;
    if (Number.isNaN(n)) return "f:nan";
    if (n === Infinity) return "f:+inf";
    if (n === -Infinity) return "f:-inf";
    return `f:${Object.is(n, -0) ? "0" : n.toString()}`;
  }
  if (isSqlJsonText(value)) return `t:${value.value}`;
  if (typeof value === "bigint") return `n:${value.toString()}`;
  if (typeof value === "number") {
    if (Number.isInteger(value)) return `n:${BigInt(value).toString()}`;
    if (Number.isNaN(value)) return "f:nan";
    if (value === Infinity) return "f:+inf";
    if (value === -Infinity) return "f:-inf";
    return `f:${Object.is(value, -0) ? "0" : value.toString()}`;
  }
  if (typeof value === "string") return `t:${value}`;
  let hex = "";
  for (const byte of value) hex += byte.toString(16).padStart(2, "0");
  return `b:${hex}`;
}
