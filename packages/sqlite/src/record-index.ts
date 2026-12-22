/**
 * One collection's records by a key of their own, the way a database index holds them.
 *
 * It follows the collection from version to version, so a read costs what was written since the
 * last one, where filtering or sorting a list costs every record each time.
 */
import type { CoreTables } from "./core-tables.js"
import { type RowsVersion, rowChanges, StoredRow } from "./rows.js"

export type RecordIndexOptions<V, K> = {
  /**
   * What to find a record by; `undefined` leaves the record out. It sees the stored value itself,
   * which it must not change, and nothing else may decide the answer.
   */
  key: (value: V) => K | undefined
  /** The order of two keys. Records with equal keys follow each other oldest first. */
  order: (left: K, right: K) => number
}

/** A record in an index. The value is the stored one, shared and frozen. */
export class IndexedRecord<V, K> {
  constructor(
    private readonly stored: StoredRow,
    readonly key: K,
  ) {}
  get id(): string {
    return this.stored.row.id
  }
  get seq(): number {
    return this.stored.view().seq
  }
  get value(): V {
    return this.stored.view().value as V
  }
}

/** The place of the first item `test` holds for, in a list where it holds for all that follow. */
export const firstWhere = <I>(items: readonly I[], test: (item: I) => boolean): number => {
  let low = 0
  let high = items.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (test(items[middle] as I)) high = middle
    else low = middle + 1
  }
  return low
}

export class RecordIndex<V, K> {
  private records: readonly IndexedRecord<V, K>[] = []
  private readonly byId = new Map<string, IndexedRecord<V, K>>()
  /** The version of the collection that `records` matches. */
  private seen: RowsVersion | undefined

  constructor(
    private readonly tables: CoreTables,
    private readonly namespace: string,
    private readonly collection: string,
    private readonly options: RecordIndexOptions<V, K>,
  ) {}

  /** Every record that has a key, in order. Later writes leave the list alone. */
  all(): readonly IndexedRecord<V, K>[] {
    const rows = this.tables.rows(this.namespace, this.collection)
    if (!rows)
      // The database can change without a sign, so there is nothing to follow.
      return this.tables
        .query(this.namespace, this.collection)
        .flatMap((row) => this.indexed(new StoredRow(row)) ?? [])
        .sort(this.compare)
    const version = rows.version()
    if (version !== this.seen) this.follow(version)
    return this.records
  }

  /**
   * The records with the keys `place` says 0 for. It compares a key to what is looked for, as
   * `order(key, wanted)` would, and may look at only the first part of what the order looks at.
   */
  matching(place: (key: K) => number): readonly IndexedRecord<V, K>[] {
    const records = this.all()
    return records.slice(
      firstWhere(records, ({ key }) => place(key) >= 0),
      firstWhere(records, ({ key }) => place(key) > 0),
    )
  }

  private readonly compare = (left: IndexedRecord<V, K>, right: IndexedRecord<V, K>): number =>
    this.options.order(left.key, right.key) || left.seq - right.seq

  private indexed(row: StoredRow): IndexedRecord<V, K> | undefined {
    const key = this.options.key(row.view().value as V)
    return key === undefined ? undefined : new IndexedRecord<V, K>(row, key)
  }

  private follow(version: RowsVersion): void {
    const { put, remove } = rowChanges(this.seen, version)
    // All keys first: one that throws must leave the index as it was.
    const added = put.flatMap((row) => this.indexed(row) ?? [])
    const gone: IndexedRecord<V, K>[] = []
    for (const id of [...remove, ...put.map(({ row }) => row.id)]) {
      const old = this.byId.get(id)
      if (old) gone.push(old)
      this.byId.delete(id)
    }
    for (const record of added) this.byId.set(record.id, record)
    if ((added.length + gone.length) * 4 > this.records.length)
      this.records = [...this.byId.values()].sort(this.compare)
    else if (added.length + gone.length > 0) {
      const records = this.records.slice()
      for (const old of gone) {
        const at = firstWhere(records, (each) => this.compare(each, old) >= 0)
        // Keys such as NaN have no order, so the search can miss.
        records.splice(records[at] === old ? at : records.indexOf(old), 1)
      }
      for (const record of added)
        records.splice(
          firstWhere(records, (each) => this.compare(each, record) > 0),
          0,
          record,
        )
      this.records = records
    }
    this.seen = version
  }
}
