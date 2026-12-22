import { coreTables, type NamespaceRows, type SqliteClient } from "@crvouga/emulates-sqlite"
import { closeJournal, openJournal } from "./write-journal.js"

/**
 * A point-in-time copy of everything a service namespace holds.
 *
 * All service state lives in the two core tables keyed by namespace, so a snapshot
 * is generic: any service gets per-test rollback without knowing its own schema.
 * Restoring is much cheaper than rebuilding a namespace from a corpus.
 */
export type NamespaceSnapshot = NamespaceRows

/**
 * @deprecated Low-level Timeline payload capture retained for API compatibility. Provider code
 * must use the runtime Timeline or `withNamespaceRollback`.
 */
export const snapshotNamespace = (sqlite: SqliteClient, namespace: string): NamespaceSnapshot => ({
  namespace,
  records: sqlite
    .prepare(
      "SELECT collection, id, seq, value FROM emulates_records WHERE namespace = ? ORDER BY collection, seq",
    )
    .all<{ collection: string; id: string; seq: number; value: string }>(namespace),
  sequences: sqlite
    .prepare(
      "SELECT name, kind, value FROM emulates_sequences WHERE namespace = ? ORDER BY name, kind",
    )
    .all<{ name: string; kind: string; value: number }>(namespace),
})

/**
 * Replace a namespace's contents with `snapshot`. Restoring is an assignment, not a merge:
 * records created since the snapshot are gone afterwards. Only the rows that differ are written.
 *
 * @deprecated Low-level Timeline payload restore retained for API compatibility. Provider code
 * must use the runtime Timeline or `withNamespaceRollback`.
 */
export const restoreNamespace = (
  sqlite: SqliteClient,
  namespace: string,
  snapshot: NamespaceSnapshot,
): void => coreTables(sqlite).restore(namespace, snapshot)

/**
 * A checkpoint's rows: what the namespace holds now, frozen. Unlike {@link snapshotNamespace} it
 * is the same object until something is written, and its cost follows the writes since the last
 * one, unless the client cannot say what changed (see `SqliteClient.revision`).
 */
export const captureNamespace = (sqlite: SqliteClient, namespace: string): NamespaceSnapshot =>
  coreTables(sqlite).capture(namespace)

/**
 * Execute asynchronous service work atomically: on a throw, every record and collection
 * sequence `run` wrote in `namespace` goes back to how it was. Only the rows the work touched
 * are saved and restored, so the cost follows the write, not the size of the namespace. Every
 * namespace write goes through {@link Collection}, which records into the open journal. This is
 * the prescribed escape hatch when the SQLite adapter cannot hold a transaction across `await`;
 * service code should not coordinate raw namespace snapshots itself.
 */
export const withNamespaceRollback = async <T>(
  sqlite: SqliteClient,
  namespace: string,
  run: () => Promise<T>,
): Promise<T> => {
  const journal = openJournal(sqlite, namespace)
  try {
    return await run()
  } catch (error) {
    journal.restore(sqlite, namespace)
    throw error
  } finally {
    closeJournal(sqlite, namespace, journal)
  }
}
