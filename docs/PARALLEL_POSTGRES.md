# Isolate Postgres per test

Run your migrations once, then start every test from a copy of the result. No container and no cleanup.

<!-- search: postgres parallel workers isolation pg database per test snapshot migrations testcontainers benchmark pglite -->

```sh
npm install -D emulates pg vitest
```

```ts
import pg from "pg"
import { serve } from "emulates/postgres/wire"
import { afterEach, beforeAll, beforeEach, expect, test } from "vitest"

let template: ReturnType<Awaited<ReturnType<typeof serve>>["snapshot"]>
let server: Awaited<ReturnType<typeof serve>>
let db: pg.Client

// Once per file: run the migrations and keep a snapshot of the result.
beforeAll(async () => {
  const setup = await serve({ port: 0 })
  const client = new pg.Client({ connectionString: setup.connectionString })
  await client.connect()
  await client.query("CREATE TABLE users (id serial PRIMARY KEY, email text UNIQUE NOT NULL)")
  await client.end()
  template = setup.snapshot()
  await setup.close()
})

// Before each test: a new database that starts from the snapshot.
beforeEach(async () => {
  server = await serve({ port: 0, database: template })
  db = new pg.Client({ connectionString: server.connectionString })
  await db.connect()
})

afterEach(async () => {
  await db.end()
  await server.close()
})

test("adds a user", async () => {
  await db.query("INSERT INTO users (email) VALUES ('ada@example.com')")
  const { rows } = await db.query("SELECT id, email FROM users")
  expect(rows).toEqual([{ id: 1, email: "ada@example.com" }])
})

test("does not see the other test's user", async () => {
  const { rows } = await db.query("SELECT id, email FROM users")
  expect(rows).toEqual([])
})
```

Starting from a snapshot is cheap enough to do for every test, so you never truncate tables or roll back transactions. Each test has its own server and port, so tests and test files can run in parallel.

If your app opens its own pool, pass it `server.connectionString` instead of creating a client.

## With a fleet

If the database runs in a separate process, give each worker a namespace in [`emulates.json`](FLEETS.md):

```json
{
  "services": {
    "postgres": {
      "protocol": "postgres",
      "port": 0,
      "namespaces": { "worker-1": "app", "worker-2": "app" }
    }
  }
}
```

Each worker connects to its own URL, listed in the ready file at `services.postgres.namespaces.endpoints["worker-1"]`. A request header cannot pick the database, because Postgres connections have no headers.

## Compared with a container

Medians of five runs on Linux with Bun 1.4.0 and a Ryzen 9 9955HX:

| Engine | New database and table | 150 statements |
| --- | ---: | ---: |
| emulates | 0.26 ms | 4.13 ms |
| PGlite 0.5.8 | 581 ms | 14.86 ms |
| PostgreSQL 18.7 in Docker Compose | 1,184 ms | 4.11 ms |

The time saved is all setup. A suite that starts one container and keeps it pays that second only once. The [benchmark](https://github.com/crvouga-organization/emulates/tree/main/scripts/awareness/benchmarks) and its [raw results](https://github.com/crvouga-organization/emulates/blob/main/scripts/awareness/benchmarks/compose-sample.json) are in the repository.

## Limits

The emulator covers most of PostgreSQL's SQL, not all of it. Check your extensions and queries against the [compatibility notes](https://github.com/crvouga-organization/emulates/blob/main/packages/service/postgres/COMPATIBILITY.md), and keep a few tests on a real server if you depend on planner behavior, locking under load or an extension.
