import {
  type CoreTables,
  coreTables,
  type RecordDocument,
  type RecordIndex,
  type RecordIndexOptions,
  type SqliteClient,
  StoredRow,
} from "@crvouga/emulates-sqlite"
import { openJournals } from "./write-journal.js"

/** Every stored record carries a monotonically increasing sequence for stable ordering. */
export type Stored<T> = { seq: number; value: T }

/** A value shared with every other reader, so nothing in it may be changed. */
export type Frozen<T> = T extends object ? { readonly [K in keyof T]: Frozen<T[K]> } : T

export type ListRecordsOptions<T> = {
  /**
   * Keep only records passing the predicate. It looks at the stored value itself, not at a copy,
   * so it must not change it: doing so throws.
   */
  where?: (value: T, seq: number) => boolean
  /** Sort order; default newest first. */
  order?: "newest" | "oldest"
}

/** What {@link Collection.index} finds the records by. */
export type IndexOptions<T, K> = {
  /**
   * The record's key; `undefined` leaves the record out. It sees the stored value itself, which
   * it must not change, and nothing but that value may decide the answer.
   */
  key: (value: T) => K | undefined
  /** The order of two keys. Records with equal keys follow each other oldest first. */
  order: (left: K, right: K) => number
}

/** A collection's records in the order of their keys. The values are shared and frozen. */
export type CollectionIndex<T, K> = RecordIndex<Frozen<T>, K>

const RECORD_LIMITS = new WeakMap<SqliteClient, Map<string, number>>()

const limitFor = (sqlite: SqliteClient, namespace: string): number | undefined => {
  const limits = RECORD_LIMITS.get(sqlite)
  if (!limits) return undefined
  let owner: string | undefined
  for (const service of limits.keys())
    if (
      (namespace === service || namespace.startsWith(`${service}:`)) &&
      (owner === undefined || service.length > owner.length)
    )
      owner = service
  return owner === undefined ? undefined : limits.get(owner)
}

/** A write that would store more records in one namespace than the runtime's `maxRecords`. */
export class RecordLimitError extends RangeError {
  constructor(readonly limit: number) {
    super(
      `this namespace already holds ${limit} records, the most maxRecords allows; reset or delete the namespace to free them`,
    )
    this.name = "RecordLimitError"
  }
}

/** How a request that hit the record cap is answered: `507`, in the admin error shape. */
export const recordLimitResponse = (error: RecordLimitError): Response =>
  new Response(JSON.stringify({ error: { type: "emulates_admin", message: error.message } }), {
    status: 507,
    headers: { "content-type": "application/json; charset=utf-8" },
  })

/**
 * Cap the records each namespace of `service` may hold in `sqlite`, or lift the cap with
 * `undefined`. Storage namespaces are `service` and `service:<name>`; another service sharing
 * the database is not capped. Inserting a new id past it throws {@link RecordLimitError};
 * replacing a record never does.
 */
export const setRecordLimit = (
  sqlite: SqliteClient,
  service: string,
  limit: number | undefined,
): void => {
  let limits = RECORD_LIMITS.get(sqlite)
  if (limit === undefined) {
    limits?.delete(service)
    return
  }
  if (!limits) {
    limits = new Map()
    RECORD_LIMITS.set(sqlite, limits)
  }
  limits.set(service, limit)
}

/**
 * A SQLite-backed table of JSON records addressed by id. Ordering is by insertion
 * sequence, never by id lexicographic order, so list semantics stay stable.
 */
export class Collection<T> {
  private readonly tables: CoreTables

  constructor(
    private readonly sqlite: SqliteClient,
    /** Storage namespace. Admin introspection uses this to ignore another namespace's tables. */
    readonly namespace: string,
    /** Table name inside the namespace. Stable across resets of the rows themselves. */
    readonly collectionName: string,
  ) {
    this.tables = coreTables(sqlite)
  }

  /** Note the record's current row in every open rollback journal that has not seen it yet. */
  private journalRecord(id: string): void {
    const journals = openJournals(this.sqlite, this.namespace)
    if (!journals) return
    const key = `${this.collectionName}\u0000${id}`
    let before: { seq: number; value: string } | null | undefined
    for (const journal of journals) {
      if (journal.records.has(key)) continue
      if (before === undefined)
        before = this.tables.record(this.namespace, this.collectionName, id) ?? null
      journal.records.set(key, { collection: this.collectionName, id, before })
    }
  }

  /**
   * Run one operation's reads and writes as a unit. When nothing else can write in between, the
   * writes only have to come after everything that can fail; a transaction would make the engine
   * copy what they touch. Otherwise a transaction it is.
   */
  private together<R>(id: string, run: () => R): R {
    return this.tables.follows && typeof id === "string" ? run() : this.tables.transaction(run)
  }

  private lastSequence(): number | undefined {
    return this.tables.sequence(this.namespace, this.collectionName, "collection")
  }

  /** Move the collection's counter from `last` to the next number. */
  private advanceSequence(last: number | undefined): number {
    for (const journal of openJournals(this.sqlite, this.namespace) ?? [])
      if (!journal.sequences.has(this.collectionName))
        journal.sequences.set(this.collectionName, last ?? null)
    const next = (last ?? 0) + 1
    this.tables.putSequence(this.namespace, this.collectionName, "collection", next)
    return next
  }

  nextSequence(): number {
    return this.together("", () => this.advanceSequence(this.lastSequence()))
  }

  get(id: string): T | undefined {
    const held = this.tables.held(this.namespace, this.collectionName, id)
    if (held) return (held.read() as Stored<T>).value
    const row = this.tables.record(this.namespace, this.collectionName, id)
    return row ? (JSON.parse(row.value) as Stored<T>).value : undefined
  }

  has(id: string): boolean {
    return this.tables.record(this.namespace, this.collectionName, id) !== undefined
  }

  private assertRoom(id: string): void {
    const limit = limitFor(this.sqlite, this.namespace)
    if (limit === undefined || this.has(id)) return
    if (this.tables.count(this.namespace) < limit) return
    const error = new RecordLimitError(limit)
    for (const journal of openJournals(this.sqlite, this.namespace) ?? [])
      journal.limitHit ??= error
    throw error
  }

  /** Insert a new record, assigning it the next sequence number. */
  insert(id: string, value: T): Stored<T> {
    return this.together(id, () => {
      this.assertRoom(id)
      const last = this.lastSequence()
      const seq = (last ?? 0) + 1
      const stored = { seq, value }
      const next = { collection: this.collectionName, id, seq, value: JSON.stringify(stored) }
      this.journalRecord(id)
      this.advanceSequence(last)
      this.tables.putRecord(this.namespace, next)
      return stored
    })
  }

  /** Replace an existing record's value, keeping its position. */
  update(id: string, value: T): Stored<T> | undefined {
    return this.together(id, () => {
      const row = this.tables.record(this.namespace, this.collectionName, id)
      if (!row) return undefined
      const { seq } = row
      const stored = { seq, value }
      const next = { collection: this.collectionName, id, seq, value: JSON.stringify(stored) }
      this.journalRecord(id)
      this.tables.putRecord(this.namespace, next, true)
      return stored
    })
  }

  delete(id: string): boolean {
    this.journalRecord(id)
    return this.tables.deleteRecord(this.namespace, this.collectionName, id)
  }

  /** How many records the collection holds, without reading them. */
  count(): number {
    return this.tables.count(this.namespace, this.collectionName)
  }

  /**
   * The records, newest first unless told otherwise. Each value is a copy of the caller's own.
   * Name what you want in `where`: only the records it keeps are copied.
   */
  list(options: ListRecordsOptions<T> = {}): Array<Stored<T> & { id: string }> {
    return this.collect(options, false)
  }

  /**
   * {@link list} for a caller that only reads: the values are the stored ones, shared and frozen
   * all the way down, so nothing is copied however many there are. Writing to one throws.
   */
  view(options: ListRecordsOptions<T> = {}): Array<Frozen<Stored<T>> & { readonly id: string }> {
    return this.collect(options, true) as Array<Frozen<Stored<T>> & { readonly id: string }>
  }

  /**
   * The records in the order of a key of their own, as a database index holds them. Make it once
   * and keep it: it follows the collection, so a read costs what was written since the last one,
   * where {@link list} and {@link view} look at every record each time.
   */
  index<K>(options: IndexOptions<T, K>): CollectionIndex<T, K> {
    return this.tables.index(
      this.namespace,
      this.collectionName,
      options as RecordIndexOptions<Frozen<T>, K>,
    )
  }

  private collect(
    { where, order }: ListRecordsOptions<T>,
    shared: boolean,
  ): Array<Stored<T> & { id: string }> {
    const out: Array<Stored<T> & { id: string }> = []
    const passes = where && ((seen: RecordDocument) => where((seen as Stored<T>).value, seen.seq))
    const rows = this.tables.rows(this.namespace, this.collectionName)
    let inOrder = rows !== undefined
    const take = (each: StoredRow): undefined => {
      if (passes && !passes(each.view())) return
      const { seq, value } = (shared ? each.view() : each.read()) as Stored<T>
      if (seq !== each.row.seq) inOrder = false
      out.push({ id: each.row.id, seq, value })
    }
    if (rows) rows.each(order !== "oldest", take)
    else
      for (const row of this.tables.query(this.namespace, this.collectionName))
        take(new StoredRow(row))
    if (!inOrder) out.sort((a, b) => (order === "oldest" ? a.seq - b.seq : b.seq - a.seq))
    return out
  }
}
