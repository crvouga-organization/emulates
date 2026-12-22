import { coreTables, type SqliteClient } from "@crvouga/emulates-sqlite"

type RecordImage = { seq: number; value: string } | null

/**
 * The rows a rollback scope must put back: each record and collection sequence as it was before
 * the scope first wrote it (`null` when it did not exist yet).
 */
export class WriteJournal {
  readonly records = new Map<string, { collection: string; id: string; before: RecordImage }>()
  readonly sequences = new Map<string, number | null>()
  /** The first write in this scope refused for the record cap, if one was. */
  limitHit: RangeError | undefined = undefined

  restore(sqlite: SqliteClient, namespace: string): void {
    const tables = coreTables(sqlite)
    tables.transaction(() => {
      for (const { collection, id, before } of this.records.values()) {
        if (before)
          tables.putRecord(namespace, { collection, id, seq: before.seq, value: before.value })
        else tables.deleteRecord(namespace, collection, id)
      }
      for (const [name, before] of this.sequences) {
        if (before === null) tables.deleteSequence(namespace, name, "collection")
        else tables.putSequence(namespace, name, "collection", before)
      }
    })
  }
}

const open = new WeakMap<SqliteClient, Map<string, Set<WriteJournal>>>()

/** The journals recording writes to `namespace`, innermost scope included. */
export const openJournals = (
  sqlite: SqliteClient,
  namespace: string,
): ReadonlySet<WriteJournal> | undefined => open.get(sqlite)?.get(namespace)

export const openJournal = (sqlite: SqliteClient, namespace: string): WriteJournal => {
  let namespaces = open.get(sqlite)
  if (!namespaces) {
    namespaces = new Map()
    open.set(sqlite, namespaces)
  }
  let journals = namespaces.get(namespace)
  if (!journals) {
    journals = new Set()
    namespaces.set(namespace, journals)
  }
  const journal = new WriteJournal()
  journals.add(journal)
  return journal
}

export const closeJournal = (sqlite: SqliteClient, namespace: string, journal: WriteJournal) => {
  const journals = open.get(sqlite)?.get(namespace)
  if (!journals) return
  journals.delete(journal)
  if (journals.size === 0) open.get(sqlite)?.delete(namespace)
}
