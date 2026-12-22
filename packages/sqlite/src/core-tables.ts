/**
 * The one place that reads and writes `emulates_records` and `emulates_sequences`.
 *
 * The database is where the state lives. When the client can name its content
 * ({@link SqliteClient.revision}), a copy of what was read or written also stays in memory. Then a
 * list costs a look at each record instead of a query and a parse, and a checkpoint or a restore
 * costs what changed instead of what the namespace holds.
 *
 * The copy is only used while the revision says that every change since came through here. Any
 * other write drops it and the next read asks the database again; a rolled back transaction takes
 * the copy back with it. A client without a revision gets plain queries every time.
 */
import { ForkMap } from "@crvouga/emulates-core"
import type { SqliteClient, SqliteStatement } from "./client.js"
import { RecordIndex, type RecordIndexOptions } from "./record-index.js"
import {
  type RecordRow,
  Rows,
  type RowsVersion,
  rowChanges,
  SharedSequenceError,
  StoredRow,
} from "./rows.js"

export type SequenceRow = { name: string; kind: string; value: number }

/** Everything a namespace holds, as plain rows ordered by collection and sequence. */
export type NamespaceRows = {
  namespace: string
  records: RecordRow[]
  sequences: SequenceRow[]
}

/** A namespace as it was at one moment. Shares what did not change with the versions around it. */
type NamespaceVersion = {
  readonly collections: ReadonlyMap<string, RowsVersion>
  readonly sequences: ForkMap<string, number>
}

type NamespaceCopy = {
  /** The collections read so far, each with the revision it was read at. */
  readonly collections: Map<string, { rows: Rows; readAt: number }>
  /** The revision at which every collection was known, so one that is missing is empty. */
  completeAt: number | undefined
  sequences: { values: ForkMap<string, number>; readAt: number } | undefined
  /** Rows this copy cannot order or key as the database does. Everything is queried instead. */
  unusable: boolean
  /** The last version taken, and whether something was written since. */
  version: NamespaceVersion | undefined
  changed: boolean
}

const SELECT_RECORD =
  "SELECT collection, id, seq, value FROM emulates_records WHERE namespace = ? AND collection = ? AND id = ?"
const SELECT_COLLECTION =
  "SELECT collection, id, seq, value FROM emulates_records WHERE namespace = ? AND collection = ?"
const SELECT_NAMESPACE =
  "SELECT collection, id, seq, value FROM emulates_records WHERE namespace = ?"
const SELECT_SORTED = `${SELECT_NAMESPACE} ORDER BY collection, seq`
const INSERT_RECORD =
  "INSERT INTO emulates_records (namespace, collection, id, seq, value) VALUES (?, ?, ?, ?, ?)"
const UPSERT_RECORD = `INSERT INTO emulates_records (namespace, collection, id, seq, value) VALUES (?, ?, ?, ?, ?)
   ON CONFLICT(namespace, collection, id) DO UPDATE SET seq = excluded.seq, value = excluded.value`
const UPDATE_RECORD =
  "UPDATE emulates_records SET value = ? WHERE namespace = ? AND collection = ? AND id = ?"
const DELETE_RECORD =
  "DELETE FROM emulates_records WHERE namespace = ? AND collection = ? AND id = ?"
const COUNT_COLLECTION =
  "SELECT COUNT(*) AS n FROM emulates_records WHERE namespace = ? AND collection = ?"
const COUNT_NAMESPACE = "SELECT COUNT(*) AS n FROM emulates_records WHERE namespace = ?"
const CLEAR_RECORDS = "DELETE FROM emulates_records WHERE namespace = ?"
const SELECT_SEQUENCE =
  "SELECT name, kind, value FROM emulates_sequences WHERE namespace = ? AND name = ? AND kind = ?"
const SELECT_SEQUENCES =
  "SELECT name, kind, value FROM emulates_sequences WHERE namespace = ? ORDER BY name, kind"
const INSERT_SEQUENCE =
  "INSERT INTO emulates_sequences (namespace, name, kind, value) VALUES (?, ?, ?, ?)"
const UPSERT_SEQUENCE = `INSERT INTO emulates_sequences (namespace, name, kind, value) VALUES (?, ?, ?, ?)
   ON CONFLICT(namespace, name, kind) DO UPDATE SET value = excluded.value`
const DELETE_SEQUENCE =
  "DELETE FROM emulates_sequences WHERE namespace = ? AND name = ? AND kind = ?"
const CLEAR_SEQUENCES = "DELETE FROM emulates_sequences WHERE namespace = ?"

/** Undo steps kept for one transaction. Rolling back past more of them reads the rows again. */
const MOST_UNDO_STEPS = 1_000

const sequenceKey = (name: string, kind: string): string => `${name}\u0000${kind}`
const sequenceRow = (key: string, value: number): SequenceRow => {
  const end = key.lastIndexOf("\u0000")
  return Object.freeze({ name: key.slice(0, end), kind: key.slice(end + 1), value })
}

const compareText = (left: string, right: string): number =>
  left < right ? -1 : left > right ? 1 : 0
const compareRecords = (left: RecordRow, right: RecordRow): number =>
  compareText(left.collection, right.collection) || left.seq - right.seq
const compareSequences = (left: SequenceRow, right: SequenceRow): number =>
  compareText(left.name, right.name) || compareText(left.kind, right.kind)

/** The versions behind the snapshots given out, so restoring one compares instead of rewriting. */
const versions = new WeakMap<NamespaceRows, NamespaceVersion>()

/** `version` as plain rows. They are put together when first read; most checkpoints never are. */
const snapshotOf = (namespace: string, version: NamespaceVersion): NamespaceRows => {
  let records: RecordRow[] | undefined
  let sequences: SequenceRow[] | undefined
  const snapshot: NamespaceRows = Object.freeze({
    namespace,
    get records() {
      records ??= Object.freeze(
        [...version.collections]
          .sort(([left], [right]) => compareText(left, right))
          .flatMap(([, { leaves }]) => leaves.flatMap((leaf) => leaf.rows.map(({ row }) => row))),
      ) as RecordRow[]
      return records
    },
    get sequences() {
      sequences ??= Object.freeze(
        [...version.sequences]
          .map(([key, value]) => sequenceRow(key, value))
          .sort(compareSequences),
      ) as SequenceRow[]
      return sequences
    },
  })
  versions.set(snapshot, version)
  return snapshot
}

/** How many records a snapshot holds, without putting its rows together. */
export const recordCount = (snapshot: NamespaceRows): number => {
  const version = versions.get(snapshot)
  if (!version) return snapshot.records.length
  let total = 0
  for (const { size } of version.collections.values()) total += size
  return total
}

const sequenceChanges = (
  from: ForkMap<string, number>,
  to: ForkMap<string, number>,
): { key: string; value: number | undefined }[] => {
  const changes: { key: string; value: number | undefined }[] = []
  for (const change of to.changes(from)) {
    const value = change.deleted ? undefined : change.value
    if (from.get(change.key) !== value) changes.push({ key: change.key, value })
  }
  return changes
}

const sameVersion = (left: NamespaceVersion, right: NamespaceVersion): boolean => {
  if (left.collections.size !== right.collections.size) return false
  for (const [name, rows] of right.collections) {
    const before = left.collections.get(name)
    if (before === rows) continue
    if (before?.size !== rows.size || rowChanges(before, rows).put.length > 0) return false
  }
  return sequenceChanges(left.sequences, right.sequences).length === 0
}

/**
 * Merge freshly queried rows with those of the last snapshot, keeping the old object wherever
 * nothing changed, so a run of snapshots does not hold every row again. Both are sorted.
 */
const reuseRows = <T>(
  fresh: T[],
  previous: readonly T[],
  compare: (left: T, right: T) => number,
  equal: (left: T, right: T) => boolean,
): { rows: T[]; unchanged: boolean } => {
  let unchanged = fresh.length === previous.length
  let at = 0
  const rows = fresh.map((row, index) => {
    while (at < previous.length && compare(previous[at] as T, row) < 0) at++
    const old = previous[at]
    const kept =
      old !== undefined && compare(old, row) === 0 && equal(old, row) ? old : Object.freeze(row)
    if (kept !== previous[index]) unchanged = false
    return kept
  })
  return { rows, unchanged }
}

const tables = new WeakMap<SqliteClient, CoreTables>()

/** The core tables of `client`. Everything that shares a client shares these. */
export const coreTables = (client: SqliteClient): CoreTables => {
  let found = tables.get(client)
  if (!found) {
    found = new CoreTables(client)
    tables.set(client, found)
  }
  return found
}

export class CoreTables {
  private readonly statements = new Map<string, SqliteStatement>()
  private readonly copies = new Map<string, NamespaceCopy>()
  /** The revision the copies match. */
  private revision: number | undefined
  /** How to take the copies back past each write of the open transaction, oldest first. */
  private readonly undo: {
    before: number
    copy: NamespaceCopy | undefined
    revert: () => void
  }[] = []
  /** Without a revision: the last snapshot of each namespace, for the next one to reuse. */
  private readonly snapshots = new Map<string, NamespaceRows>()

  /**
   * Whether the client says when its content changes. If not, every read is a query, and writes
   * that belong together need a {@link transaction}: a client like that can be a file which
   * another process writes too.
   */
  readonly follows: boolean

  constructor(private readonly client: SqliteClient) {
    this.follows = "revision" in client && "inTransaction" in client
  }

  // ── records ──────────────────────────────────────────────────────────────

  record(namespace: string, collection: string, id: string): RecordRow | undefined {
    const copy = this.usable(namespace)
    const held = copy?.collections.get(collection)
    // Reading the whole collection for one record would cost more than the query.
    if (held && typeof id === "string") return held.rows.get(id)?.row
    if (copy && copy.completeAt !== undefined && typeof id === "string") return undefined
    return this.statement(SELECT_RECORD).get<RecordRow>(namespace, collection, id)
  }

  /** The record in memory, for a reader that wants its parsed document. */
  held(namespace: string, collection: string, id: string): StoredRow | undefined {
    return this.usable(namespace)?.collections.get(collection)?.rows.get(id)
  }

  /** Write a record. With `inPlace` it is already there, under the same sequence number. */
  putRecord(namespace: string, row: RecordRow, inPlace = false): void {
    const { collection, id, seq, value } = row
    const copy = this.usable(namespace)
    const before = this.revision
    if (inPlace) this.statement(UPDATE_RECORD).run(value, namespace, collection, id)
    else this.statement(UPSERT_RECORD).run(namespace, collection, id, seq, value)
    // The database stores another type of id as text. Not noting the write drops the copy.
    if (before === undefined || typeof id !== "string") return
    let held = copy?.collections.get(collection)
    if (copy && !held && copy.completeAt !== undefined) {
      held = { rows: new Rows(), readAt: copy.completeAt }
      copy.collections.set(collection, held)
    }
    if (!copy || !held) {
      this.wrote(copy, before)
      return
    }
    const { rows } = held
    const old = rows.get(id)
    try {
      rows.put(new StoredRow({ collection, id, seq, value }))
    } catch (error) {
      if (!(error instanceof SharedSequenceError)) throw error
      this.giveUp(copy)
      this.wrote(copy, before)
      return
    }
    this.wrote(copy, before, () => {
      if (old) rows.put(old)
      else rows.delete(id)
    })
  }

  deleteRecord(namespace: string, collection: string, id: string): boolean {
    const copy = this.usable(namespace)
    const before = this.revision
    const rows = copy?.collections.get(collection)?.rows
    const old = rows?.get(id)
    const { changes } = this.statement(DELETE_RECORD).run(namespace, collection, id)
    if (before === undefined || typeof id !== "string") return changes > 0
    rows?.delete(id)
    this.wrote(copy, before, () => {
      if (old) rows?.put(old)
    })
    return changes > 0
  }

  /**
   * A collection's records in memory, read now if they are not there yet. `undefined` when the
   * database has to be asked instead ({@link query}).
   */
  rows(namespace: string, collection: string): Rows | undefined {
    const copy = this.usable(namespace, true)
    if (!copy) return undefined
    const held = copy.collections.get(collection)
    if (held) return held.rows
    const found =
      copy.completeAt === undefined
        ? this.statement(SELECT_COLLECTION).all<RecordRow>(namespace, collection)
        : []
    const readAt = copy.completeAt ?? (this.revision as number)
    return this.hold(copy, collection, found, readAt)?.rows
  }

  /** A collection's records by a key of their own. Keep it: only the first read costs them all. */
  index<V, K>(
    namespace: string,
    collection: string,
    options: RecordIndexOptions<V, K>,
  ): RecordIndex<V, K> {
    return new RecordIndex(this, namespace, collection, options)
  }

  /** A collection's rows straight from the database, in no particular order. */
  query(namespace: string, collection: string): RecordRow[] {
    return this.statement(SELECT_COLLECTION).all<RecordRow>(namespace, collection)
  }

  /** How many records `collection` holds, or the whole namespace. */
  count(namespace: string, collection?: string): number {
    if (collection !== undefined) {
      const copy = this.usable(namespace)
      const held = copy?.collections.get(collection)
      if (held) return held.rows.size
      if (copy && copy.completeAt !== undefined) return 0
      return this.queryCount(COUNT_COLLECTION, namespace, collection)
    }
    const whole = this.whole(namespace)
    if (!whole) return this.queryCount(COUNT_NAMESPACE, namespace)
    let total = 0
    for (const { rows } of whole.collections.values()) total += rows.size
    return total
  }

  // ── sequences ────────────────────────────────────────────────────────────

  sequence(namespace: string, name: string, kind: string): number | undefined {
    const values = this.sequences(this.usable(namespace, true), namespace)
    if (values) return values.get(sequenceKey(name, kind))
    return this.statement(SELECT_SEQUENCE).get<SequenceRow>(namespace, name, kind)?.value
  }

  putSequence(namespace: string, name: string, kind: string, value: number): void {
    const copy = this.usable(namespace)
    const before = this.revision
    this.statement(UPSERT_SEQUENCE).run(namespace, name, kind, value)
    if (before === undefined) return
    const values = copy?.sequences?.values
    const key = sequenceKey(name, kind)
    const old = values?.get(key)
    values?.set(key, value)
    this.wrote(copy, before, () => {
      if (old === undefined) values?.delete(key)
      else values?.set(key, old)
    })
  }

  deleteSequence(namespace: string, name: string, kind: string): void {
    const copy = this.usable(namespace)
    const before = this.revision
    this.statement(DELETE_SEQUENCE).run(namespace, name, kind)
    if (before === undefined) return
    const values = copy?.sequences?.values
    const key = sequenceKey(name, kind)
    const old = values?.get(key)
    values?.delete(key)
    this.wrote(copy, before, () => {
      if (old !== undefined) values?.set(key, old)
    })
  }

  // ── namespaces ───────────────────────────────────────────────────────────

  /**
   * Everything the namespace holds now. While nothing is written it is the same object every
   * time, and with a revision taking one costs only what was written since the last.
   */
  capture(namespace: string): NamespaceRows {
    const copy = this.whole(namespace)
    if (!copy) return this.queryAll(namespace)
    const version = this.versionOf(copy)
    const last = this.snapshots.get(namespace)
    if (last && versions.get(last) === version) return last
    const snapshot = snapshotOf(namespace, version)
    this.snapshots.set(namespace, snapshot)
    return snapshot
  }

  /** Make the namespace hold exactly what `snapshot` does, writing only what is different. */
  restore(namespace: string, snapshot: NamespaceRows): void {
    const copy = this.whole(namespace)
    const target = copy && (versions.get(snapshot) ?? this.versionFrom(copy, snapshot))
    if (!copy || !target) {
      this.rewrite(namespace, snapshot)
      return
    }
    const before = this.revision as number
    const current = this.versionOf(copy)
    const changed = [...new Set([...current.collections.keys(), ...target.collections.keys()])].map(
      (name) => {
        const to = target.collections.get(name)
        return { name, to, changes: rowChanges(current.collections.get(name), to) }
      },
    )
    const counters = sequenceChanges(current.sequences, target.sequences)
    const writes = changed.some(({ changes }) => changes.put.length || changes.remove.length)
    if (writes || counters.length > 0)
      this.client.transaction(() => {
        for (const { name, changes } of changed) {
          for (const id of changes.remove) this.statement(DELETE_RECORD).run(namespace, name, id)
          for (const { row } of changes.put)
            this.statement(UPSERT_RECORD).run(namespace, name, row.id, row.seq, row.value)
        }
        for (const { key, value } of counters) {
          const { name, kind } = sequenceRow(key, value ?? 0)
          if (value === undefined) this.statement(DELETE_SEQUENCE).run(namespace, name, kind)
          else this.statement(UPSERT_SEQUENCE).run(namespace, name, kind, value)
        }
      })
    for (const { name, to, changes } of changed) {
      if (!to) {
        copy.collections.delete(name)
        continue
      }
      const held = copy.collections.get(name) ?? { rows: new Rows(), readAt: before }
      held.rows.become(to, changes)
      copy.collections.set(name, held)
    }
    copy.sequences = { values: target.sequences.fork(), readAt: before }
    copy.version = target
    this.wrote(copy, before, () => this.giveUp(copy))
    copy.changed = false
    const own = snapshot.namespace === namespace && versions.has(snapshot)
    this.snapshots.set(namespace, own ? snapshot : snapshotOf(namespace, target))
  }

  /** Delete every record and sequence the namespace holds. */
  clear(namespace: string): void {
    this.usable(namespace)
    const before = this.revision
    this.client.transaction(() => {
      this.statement(CLEAR_RECORDS).run(namespace)
      this.statement(CLEAR_SEQUENCES).run(namespace)
    })
    this.snapshots.delete(namespace)
    this.copies.delete(namespace)
    if (before !== undefined) this.wrote(undefined, before)
  }

  /** Run writes made through these methods so that all of them happen or none do. */
  transaction<T>(run: () => T): T {
    try {
      return this.client.transaction(run)
    } finally {
      if (this.follows && !this.client.inTransaction) {
        const now = this.client.revision as number
        if (now !== this.revision) this.catchUp(now)
        this.undo.length = 0
      }
    }
  }

  // ── the copy ─────────────────────────────────────────────────────────────

  private statement(sql: string): SqliteStatement {
    let statement = this.statements.get(sql)
    if (!statement) {
      statement = this.client.prepare(sql)
      this.statements.set(sql, statement)
    }
    return statement
  }

  private queryCount(sql: string, ...params: string[]): number {
    return Number(this.statement(sql).get<{ n: number }>(...params)?.n ?? 0)
  }

  /** The namespace's copy if it can be trusted now; with `start`, an empty one to fill. */
  private usable(namespace: string, start = false): NamespaceCopy | undefined {
    if (!this.follows) return undefined
    const now = this.client.revision as number
    if (now !== this.revision) this.catchUp(now)
    let copy = this.copies.get(namespace)
    if (!copy && start) {
      copy = {
        collections: new Map(),
        completeAt: undefined,
        sequences: undefined,
        unusable: false,
        version: undefined,
        changed: true,
      }
      this.copies.set(namespace, copy)
    }
    return copy?.unusable ? undefined : copy
  }

  /** The database moved without us: back to content the copies have seen, or somewhere new. */
  private catchUp(now: number): void {
    let from = this.undo.length
    while (from > 0 && (this.undo[from - 1] as { before: number }).before >= now) from--
    if (this.undo[from]?.before === now) {
      // A rollback. What was read after that point may include what was rolled back.
      for (const { copy, revert } of this.undo.splice(from).reverse()) if (!copy?.unusable) revert()
      for (const [namespace, copy] of this.copies) {
        if (copy.unusable) this.copies.delete(namespace)
        for (const [name, { readAt }] of copy.collections)
          if (readAt > now) copy.collections.delete(name)
        if (copy.completeAt !== undefined && copy.completeAt > now) copy.completeAt = undefined
        if (copy.sequences && copy.sequences.readAt > now) copy.sequences = undefined
        copy.changed = true
      }
    } else {
      this.copies.clear()
      this.undo.length = 0
    }
    this.revision = now
  }

  /** Note a write that came through here, with how to take the copies back to before it. */
  private wrote(copy: NamespaceCopy | undefined, before: number, revert: () => void = () => {}) {
    if (copy) copy.changed = true
    if (!this.client.inTransaction || this.undo.length === MOST_UNDO_STEPS) this.undo.length = 0
    if (this.client.inTransaction) this.undo.push({ before, copy, revert })
    this.revision = this.client.revision
  }

  /** Stop using a namespace's copy until its content is replaced. */
  private giveUp(copy: NamespaceCopy): void {
    copy.unusable = true
    copy.collections.clear()
    copy.completeAt = undefined
    copy.sequences = undefined
    copy.version = undefined
  }

  private hold(copy: NamespaceCopy, collection: string, found: RecordRow[], readAt: number) {
    const regular = found.every(
      (row) =>
        typeof row.id === "string" && typeof row.value === "string" && Number.isFinite(row.seq),
    )
    found.sort((left, right) => left.seq - right.seq)
    try {
      if (!regular) throw new SharedSequenceError()
      const held = { rows: Rows.from(found.map((row) => new StoredRow(row))), readAt }
      copy.collections.set(collection, held)
      return held
    } catch (error) {
      if (!(error instanceof SharedSequenceError)) throw error
      this.giveUp(copy)
      return undefined
    }
  }

  private sequences(
    copy: NamespaceCopy | undefined,
    namespace: string,
  ): ForkMap<string, number> | undefined {
    if (!copy) return undefined
    if (!copy.sequences) {
      const rows = this.statement(SELECT_SEQUENCES).all<SequenceRow>(namespace)
      if (!rows.every(({ value }) => typeof value === "number")) {
        this.giveUp(copy)
        return undefined
      }
      copy.sequences = {
        values: new ForkMap(rows.map(({ name, kind, value }) => [sequenceKey(name, kind), value])),
        readAt: this.revision as number,
      }
    }
    return copy.sequences.values
  }

  /** The namespace's copy with everything in it, reading what is not there yet. */
  private whole(namespace: string): NamespaceCopy | undefined {
    const copy = this.usable(namespace, true)
    if (!copy || !this.sequences(copy, namespace)) return undefined
    if (copy.completeAt !== undefined) return copy
    const missing = new Map<string, RecordRow[]>()
    for (const row of this.statement(SELECT_NAMESPACE).all<RecordRow>(namespace)) {
      if (copy.collections.has(row.collection)) continue
      const rows = missing.get(row.collection)
      if (rows) rows.push(row)
      else missing.set(row.collection, [row])
    }
    const readAt = this.revision as number
    for (const [collection, rows] of missing)
      if (!this.hold(copy, collection, rows, readAt)) return undefined
    copy.completeAt = readAt
    return copy
  }

  private versionOf(copy: NamespaceCopy): NamespaceVersion {
    if (copy.version && !copy.changed) return copy.version
    const collections = new Map<string, RowsVersion>()
    for (const [name, { rows }] of copy.collections)
      if (rows.size > 0) collections.set(name, rows.version())
    const sequences = (copy.sequences as { values: ForkMap<string, number> }).values.fork()
    const version = { collections, sequences }
    // Something was written and undone, or written back as it was: still the same content.
    if (!copy.version || !sameVersion(copy.version, version)) copy.version = version
    copy.changed = false
    return copy.version
  }

  /** The version a snapshot from elsewhere describes, or `undefined` if it cannot be one. */
  private versionFrom(copy: NamespaceCopy, snapshot: NamespaceRows): NamespaceVersion | undefined {
    const grouped = new Map<string, Map<string, StoredRow>>()
    for (const { collection, id, seq, value } of snapshot.records) {
      if (typeof collection !== "string" || typeof id !== "string") return undefined
      if (typeof value !== "string" || !Number.isSafeInteger(seq)) return undefined
      let rows = grouped.get(collection)
      if (!rows) {
        rows = new Map()
        grouped.set(collection, rows)
      }
      if (rows.has(id)) return undefined
      const held = copy.collections.get(collection)?.rows.get(id)
      const same = held?.row.seq === seq && held.row.value === value
      rows.set(id, same ? held : new StoredRow({ collection, id, seq, value }))
    }
    const collections = new Map<string, RowsVersion>()
    try {
      for (const [name, rows] of grouped)
        collections.set(
          name,
          Rows.from([...rows.values()].sort((a, b) => a.row.seq - b.row.seq)).version(),
        )
    } catch (error) {
      if (error instanceof SharedSequenceError) return undefined
      throw error
    }
    const sequences = new ForkMap<string, number>()
    for (const { name, kind, value } of snapshot.sequences) {
      const key = sequenceKey(name, kind)
      if (typeof value !== "number" || sequences.has(key)) return undefined
      sequences.set(key, value)
    }
    return { collections, sequences }
  }

  // ── without a copy ───────────────────────────────────────────────────────

  private queryAll(namespace: string): NamespaceRows {
    const previous = this.snapshots.get(namespace)
    const records = reuseRows(
      this.statement(SELECT_SORTED).all<RecordRow>(namespace),
      previous?.records ?? [],
      compareRecords,
      (left, right) => left.id === right.id && left.value === right.value,
    )
    const sequences = reuseRows(
      this.statement(SELECT_SEQUENCES).all<SequenceRow>(namespace),
      previous?.sequences ?? [],
      compareSequences,
      (left, right) => left.value === right.value,
    )
    if (previous && records.unchanged && sequences.unchanged) return previous
    const snapshot = Object.freeze({
      namespace,
      records: records.unchanged && previous ? previous.records : Object.freeze(records.rows),
      sequences:
        sequences.unchanged && previous ? previous.sequences : Object.freeze(sequences.rows),
    }) as NamespaceRows
    this.snapshots.set(namespace, snapshot)
    return snapshot
  }

  private rewrite(namespace: string, snapshot: NamespaceRows): void {
    const copy = this.usable(namespace)
    const before = this.revision
    this.client.transaction(() => {
      this.statement(CLEAR_RECORDS).run(namespace)
      this.statement(CLEAR_SEQUENCES).run(namespace)
      for (const { collection, id, seq, value } of snapshot.records)
        this.statement(INSERT_RECORD).run(namespace, collection, id, seq, value)
      for (const { name, kind, value } of snapshot.sequences)
        this.statement(INSERT_SEQUENCE).run(namespace, name, kind, value)
    })
    this.copies.delete(namespace)
    this.snapshots.set(namespace, snapshot)
    if (before !== undefined) this.wrote(copy, before)
  }
}
