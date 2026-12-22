# @crvouga/emulates-sqlite

> **Internal package — not published to npm.** The emulates distribution bundles the helpers it needs. It is documented here for contributors to this repo.

The synchronous `SqliteClient` port every emulates emulator stores its state in, plus the default
client and an idempotent migration runner. Use it to type the optional `sqlite` option you pass to a
provider emulator (to share one database, or to inspect state), or when building a custom service. You
do not need it just to use an emulator: omit `sqlite` and each emulator creates its own in-memory database.

## Install

```bash
bun run setup   # from the repository root
```

ESM only, portable (Node >=22, Bun >=1.2, browsers). The default client is the pure-TypeScript
in-memory `emulates/sqlite`, installed as a dependency.

## Usage

```ts
import {
  createDefaultSqlite,
  listAppliedMigrations,
  type Migration,
  migrate,
  migrateCore,
  resolveSqlite,
  type SqliteClient,
} from "@crvouga/emulates-sqlite"

// A fresh in-memory database. Any client with exec/prepare/transaction also works
// (better-sqlite3, a wrapped bun:sqlite, emulates/sqlite's Database).
const sqlite: SqliteClient = resolveSqlite(undefined) // same as createDefaultSqlite()

migrateCore(sqlite) // emulates_records + emulates_sequences; emulators do this on boot

const migrations: Migration[] = [
  { id: "001_kv", sql: "CREATE TABLE kv (k TEXT PRIMARY KEY, v INTEGER NOT NULL)" },
]
migrate(sqlite, migrations)
migrate(sqlite, migrations) // no-op: already-applied ids are skipped
console.log(listAppliedMigrations(sqlite).includes("001_kv")) // true

// Bind values are rest arguments on each call; there is no sticky bind().
sqlite.prepare("INSERT INTO kv (k, v) VALUES (?, ?)").run("a", 1)
const row = sqlite.prepare("SELECT v FROM kv WHERE k = ?").get<{ v: number }>("a")
console.log(row?.v) // 1

// Share one client between emulators: each emulator keeps its records in its own namespace.
const shared = createDefaultSqlite()
void shared // e.g. new StripeAPI({ sqlite: shared }) from emulates/stripe
```

All methods are synchronous; do not `await` them.

## API

| Export | Signature | Description |
| --- | --- | --- |
| `createDefaultSqlite` | `() => SqliteClient` | New in-memory `emulates/sqlite` `Database`. |
| `resolveSqlite` | `(sqlite?: SqliteClient) => SqliteClient` | Return the injected client, or `createDefaultSqlite()`. |
| `migrate` | `(sqlite, migrations: readonly Migration[]) => void` | Apply pending migrations in order, all in one transaction. Idempotent by `id`. Throws, applying nothing, if the list repeats an `id`. |
| `listAppliedMigrations` | `(sqlite) => string[]` | Applied ids in the order they were applied (`applied_at`, then insertion order within the same second). |
| `CORE_MIGRATIONS` | `readonly Migration[]` | Core schema: `emulates_records` (namespaced JSON records) and `emulates_sequences`. |
| `migrateCore` | `(sqlite) => void` | `migrate(sqlite, CORE_MIGRATIONS)`. |
| `clearNamespace` | `(sqlite, namespace: string) => void` | Delete every record and sequence in a namespace (what an emulator's `reset()` does). |
| `coreTables` | `(sqlite) => CoreTables` | The one reader and writer of the two core tables: records, sequences, `capture` and `restore`. See below. |
| `recordCount` | `(snapshot: NamespaceRows) => number` | How many records a captured snapshot holds, without listing them. |

### `coreTables` and the client's revision

The database is where the state lives. A client that also has `revision` and `inTransaction`, as the
default one does, lets `coreTables` keep a copy of the rows in memory: `revision` names the
database's exact content, so the copy is used only while nothing else has written, and goes back with
a transaction that is rolled back. Lists then cost a look at each record, and a `capture` or `restore`
costs the rows that changed. Any other client is asked with a query every time.

Write the core tables through `coreTables`, or through `Collection` and `IdSequence` in
`@crvouga/emulates-service`. Writing them with SQL of your own is safe, but drops the copy, so the
next list reads the collection again.

Types:

- `SqliteClient`: `{ exec(sql): void; prepare(sql): SqliteStatement; transaction<T>(fn: () => T): T }`,
  and optionally `revision: number` and `inTransaction: boolean`. Duck-typed; `transaction` must run
  `fn` immediately and return its result.
- `SqliteStatement`: `run(...params)`, `all<T>(...params): T[]`, `get<T>(...params): T | undefined`.
- `SqliteRunResult`: `{ changes: number; lastInsertRowid: number | bigint }`.
- `SqliteValue`: `null | number | bigint | string | Uint8Array | boolean`.
- `NamespaceRows`: `{ namespace; records: RecordRow[]; sequences: SequenceRow[] }`, everything one
  namespace holds.
- `Migration`: `{ id: string; sql: string }`. Ids are stored in `schema_migrations`; keep them unique
  and never edit an applied migration.

## Related

- `emulates/sqlite`: the default in-memory SQLite engine.
- `@crvouga/emulates-service`: `bootSqlite`, `Collection` and `IdSequence` on top of this port.

Part of [emulates](https://github.com/crvouga-organization/emulates).
