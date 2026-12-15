import type { SqliteClient } from "./client.js"
import { type Migration, migrate } from "./migrate.js"

/**
 * Core emulates service schema: namespaced JSON records and counters.
 *
 * Applied on every service boot via {@link migrateCore}.
 */
export const CORE_MIGRATIONS: readonly Migration[] = [
  {
    id: "20260322_core_records_sequences",
    sql: `
      CREATE TABLE IF NOT EXISTS emulates_records (
        namespace TEXT NOT NULL,
        collection TEXT NOT NULL,
        id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (namespace, collection, id)
      );
      CREATE INDEX IF NOT EXISTS emulates_records_seq
        ON emulates_records (namespace, collection, seq);
      CREATE TABLE IF NOT EXISTS emulates_sequences (
        namespace TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        value INTEGER NOT NULL,
        PRIMARY KEY (namespace, name, kind)
      );
    `,
  },
]

const namesOf = (sqlite: SqliteClient, type: "table" | "index"): Set<string> =>
  new Set(
    sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = ?")
      .all<{ name: string }>(type)
      .map((row) => row.name),
  )

/** Apply {@link CORE_MIGRATIONS}, then rename a database that still uses the former table names. */
export const migrateCore = (sqlite: SqliteClient): void => {
  migrate(sqlite, CORE_MIGRATIONS)
  const tables = namesOf(sqlite, "table")
  const indexes = namesOf(sqlite, "index")
  if (tables.has("emulates_records") && tables.has("emulates_sequences")) return
  // A database that already recorded the core migration can have a previous prefix.
  // Only accept an unambiguous pair with the corresponding core sequence index.
  const candidates = [...tables]
    .filter((name) => /^[a-z]+_records$/.test(name))
    .map((name) => name.slice(0, -8))
    .filter((prefix) => tables.has(prefix + "_sequences") && indexes.has(prefix + "_records_seq"))
  const [prefix] = candidates
  if (!prefix || candidates.length !== 1) throw Error("Cannot identify existing core tables")
  sqlite.transaction(() => {
    sqlite.exec(`ALTER TABLE ${prefix}_records RENAME TO emulates_records`)
    sqlite.exec(`ALTER TABLE ${prefix}_sequences RENAME TO emulates_sequences`)
    sqlite.exec(`DROP INDEX ${prefix}_records_seq`)
    sqlite.exec(
      "CREATE INDEX emulates_records_seq ON emulates_records (namespace, collection, seq)",
    )
  })
}

/** Delete every record and sequence belonging to `namespace`. */
export const clearNamespace = (sqlite: SqliteClient, namespace: string): void => {
  sqlite.transaction(() => {
    sqlite.prepare("DELETE FROM emulates_records WHERE namespace = ?").run(namespace)
    sqlite.prepare("DELETE FROM emulates_sequences WHERE namespace = ?").run(namespace)
  })
}
