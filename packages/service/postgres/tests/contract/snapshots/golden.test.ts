import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { createServer } from "node:net"
import { join } from "node:path"
import { readDurableJournal } from "@crvouga/emulates-core"
import pg from "pg"
import { Database, Snapshot } from "../../../src/index.ts"
import { decodeBufferedDatabase } from "../../../src/api/buffered.ts"
import { packKindOf } from "../../../src/storage/columnar-slab.ts"
import { Connection } from "../../../src/wire/connection.ts"
import { Cluster } from "../../../src/wire/cluster.ts"
import { createWireServer } from "../../../src/wire/transport.ts"

const fixturesDir = join(import.meta.dir, "../../fixtures")
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

const PGMM_SHA = "e3249f5896abbe9f61e09417f51b6e012add0aeaca450cfb13fae607fd427245"
const MBDJ_SHA = "bc2a8d3c1a1b59ecfc4fafbe71a35bceea7ed587ec9ede6e95dd4fbd131a32be"
const MULTI_SHA = "d47bb74e800a219f107e603ea1aa0f786b5b3f0bba2a7cdc6d29084a1cf320d1"

test("golden PGMM v3 fixture stays byte-pinned and decodes all types and ASTs accurately", () => {
  const bytes = new Uint8Array(readFileSync(join(fixturesDir, "pgmm-v3-rich.bin")))
  expect(sha256(bytes)).toBe(PGMM_SHA)

  const db = Snapshot.decode(bytes).open()
  try {
    const floats = db.query<{ big_num: number; neg_zero: number }>(
      "SELECT big_num, neg_zero FROM items ORDER BY id",
    )
    expect(typeof floats[0]?.big_num).toBe("number")
    expect(floats[0]?.big_num).toBe(1e20)
    expect(typeof floats[0]?.neg_zero).toBe("number")
    expect(floats[0]?.neg_zero).toBe(0)
    expect(typeof floats[1]?.big_num).toBe("number")
    expect(floats[1]?.big_num).toBe(-1e25)
    // Verify -0.0 and non-safe integer floats never route through PACK_INT (PACK_FLOAT = 2).
    expect(packKindOf(-0)).toBe(packKindOf(0.5))
    expect(packKindOf(1e20)).toBe(packKindOf(0.5))

    // Bigint/timestamptz inside arrays, composite records, and xid8 survive PGMM v3 decode.
    const exprs = db.query<{
      n: string
      next_ts: string
      rid: string
      rts: string
      xid_lt: boolean
      fn_out: number
    }>(`
      SELECT
        (nums[1] + 1)::text AS n,
        (stamps[1] + interval '1 second')::text AS next_ts,
        ((rec).id + 1)::text AS rid,
        ((rec).ts + interval '1 second')::text AS rts,
        xid < pg_current_xact_id() AS xid_lt,
        add_one(41) AS fn_out
      FROM items
      ORDER BY id
      LIMIT 1
    `)
    expect(exprs[0]?.n).toBe("2")
    expect(exprs[0]?.next_ts).toContain("2026-01-01")
    expect(exprs[0]?.rid).toBe("43")
    expect(exprs[0]?.rts).toContain("01:02:04")
    expect(exprs[0]?.xid_lt).toBe(true)
    expect(exprs[0]?.fn_out).toBe(42)

    expect(db.query("SELECT id, upper_body FROM items_view ORDER BY id")).toEqual([
      { id: 1, upper_body: "HELLO" },
      { id: 2, upper_body: "WORLD" },
    ])
    expect(db.query("SELECT id, m FROM items_mv ORDER BY id")).toHaveLength(2)
    expect(db.query("SELECT id, created_day FROM events")).toEqual([{ id: 1, created_day: 10 }])

    // Mutate and re-encode round-trip.
    db.query(
      "INSERT INTO items (big_num, neg_zero, nums, stamps, rec, xid, m, q, body) VALUES (1e22, -0.0, ARRAY[10::bigint], ARRAY['2026-03-03T00:00:00Z'::timestamptz], ROW(99::bigint, '2026-03-03T00:00:00Z'::timestamptz)::pair_t, pg_current_xact_id(), 'sad', 2, 'roundtrip')",
    )
    const reopened = Snapshot.decode(db.snapshot().encode()).open()
    try {
      const row = reopened.query<{ big_num: number; neg_zero: number; r: string }>(
        "SELECT big_num, neg_zero, ((rec).id + 1)::text AS r FROM items WHERE body = 'roundtrip'",
      )[0]
      expect(row?.big_num).toBe(1e22)
      expect(row?.neg_zero).toBe(0)
      expect(row?.r).toBe("100")
    } finally {
      reopened.close()
    }
  } finally {
    db.close()
  }
})

test("golden MBDJ v1 journal decodes checkpoint + deltas and rejects non-zero reserved bytes", () => {
  const bytes = new Uint8Array(readFileSync(join(fixturesDir, "mbdj-v1-journal.bin")))
  expect(sha256(bytes)).toBe(MBDJ_SHA)

  const records = readDurableJournal(bytes)
  expect(records).toBeDefined()
  expect(records!.length).toBeGreaterThanOrEqual(2)

  const db = decodeBufferedDatabase(bytes, {})
  try {
    expect(db.query<{ c: number }>("SELECT count(*)::int AS c FROM notes")[0]?.c).toBe(502)
    expect(
      db.query<{ body: string }>("SELECT body FROM notes WHERE body LIKE 'delta-%' ORDER BY id"),
    ).toEqual([{ body: "delta-1" }, { body: "delta-2-tx" }])
  } finally {
    db.close()
  }

  const corrupted = new Uint8Array(bytes)
  corrupted[31] = 1
  expect(() => readDurableJournal(corrupted)).toThrow()
})

test("golden multi-DB v1 JSON fixture stays byte-pinned", () => {
  const bytes = new Uint8Array(readFileSync(join(fixturesDir, "multi-db-v1.json")))
  expect(sha256(bytes)).toBe(MULTI_SHA)
  const doc = JSON.parse(new TextDecoder().decode(bytes)) as {
    format: string
    namespaces: { default: { format: string; databases: { name: string; bytes: string }[] } }
  }
  expect(doc.format).toBe("emulates.service-state/v1")
  expect(doc.namespaces.default.format).toBe("emulates.postgres/v1")
  expect(doc.namespaces.default.databases.map((d) => d.name)).toEqual(["postgres", "app"])
})

test("explicit BEGIN ... COMMIT transactions append incremental MBDJ frames", async () => {
  let stored = new Database({ now: new Date("2026-01-01T00:00:00.000Z"), seed: 11 })
    .snapshot()
    .encode()
  let appends = 0
  let writes = 0
  const wire = await createWireServer({
    databaseName: "postgres",
    allowDatabaseSelection: true,
    database: new Database({ now: new Date("2026-01-01T00:00:00.000Z"), seed: 11 }),
    durable: {
      async read() {
        return new Map([["postgres", stored]])
      },
      async write(image) {
        stored = new Uint8Array(image.get("postgres")!)
        writes++
      },
      async append(name, frame) {
        if (name !== "postgres" || !stored.length) return false
        const merged = new Uint8Array(stored.length + frame.length)
        merged.set(stored)
        merged.set(frame, stored.length)
        stored = merged
        appends++
        return true
      },
    },
  })
  const server = createServer((socket) => void wire.accept(socket))
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const port = (server.address() as { port: number }).port
  const client = new pg.Client({
    host: "127.0.0.1",
    port,
    user: "postgres",
    database: "postgres",
    ssl: false,
  })
  try {
    await client.connect()
    await client.query("CREATE TABLE txlog (id serial primary key, body text not null)")
    await client.query(
      "INSERT INTO txlog (body) SELECT repeat('p', 90) || '_' || g FROM generate_series(1, 500) g",
    )
    // Prime the MBDJ checkpoint before measuring explicit transactions.
    await client.query("INSERT INTO txlog (body) VALUES ('prime-journal')")
    const writesBefore = writes
    const appendsBefore = appends
    await client.query("BEGIN")
    await client.query("INSERT INTO txlog (body) VALUES ('tx-row-1')")
    await client.query("COMMIT")
    await client.query("BEGIN")
    await client.query("INSERT INTO txlog (body) VALUES ('tx-row-2')")
    await client.query("COMMIT")
    expect(appends - appendsBefore).toBeGreaterThanOrEqual(2)
    expect(writes - writesBefore).toBe(0)
  } finally {
    await client.end()
    await wire.close()
    server.close()
  }
})

test("DROP/RENAME DATABASE postgres fail with 55000 while legacy image missing postgres boots", async () => {
  const wire = await createWireServer({
    databaseName: "postgres",
    allowDatabaseSelection: true,
  })
  const server = createServer((socket) => void wire.accept(socket))
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r))
  const port = (server.address() as { port: number }).port
  const pgClient = new pg.Client({
    host: "127.0.0.1",
    port,
    user: "postgres",
    database: "postgres",
    ssl: false,
  })
  let appBytes = new Uint8Array(0)
  try {
    await pgClient.connect()
    await pgClient.query("CREATE DATABASE app")
    await pgClient.end()
    const appClient = new pg.Client({
      host: "127.0.0.1",
      port,
      user: "postgres",
      database: "app",
      ssl: false,
    })
    await appClient.connect()
    await expect(appClient.query("DROP DATABASE postgres")).rejects.toMatchObject({ code: "55000" })
    await expect(appClient.query("ALTER DATABASE postgres RENAME TO other")).rejects.toMatchObject({
      code: "55000",
    })
    await appClient.query("CREATE TABLE keep (id int)")
    await appClient.query("INSERT INTO keep VALUES (7)")
    await appClient.end()
    const appDb = new Database()
    appDb.query("CREATE TABLE keep (id int)")
    appDb.query("INSERT INTO keep VALUES (7)")
    appBytes = appDb.snapshot().encode()
    appDb.close()
  } finally {
    await wire.close()
    server.close()
  }

  // Legacy cluster missing "postgres" still boots when allowDatabaseSelection is true.
  const recovered = await createWireServer({
    databaseName: "postgres",
    allowDatabaseSelection: true,
    durable: {
      async read() {
        return new Map([["app", appBytes]])
      },
      async write() {},
    },
  })
  const recServer = createServer((socket) => void recovered.accept(socket))
  await new Promise<void>((r) => recServer.listen(0, "127.0.0.1", r))
  const recPort = (recServer.address() as { port: number }).port
  const recClient = new pg.Client({
    host: "127.0.0.1",
    port: recPort,
    user: "postgres",
    database: "app",
    ssl: false,
  })
  try {
    await recClient.connect()
    expect((await recClient.query("SELECT id FROM keep")).rows).toEqual([{ id: 7 }])
  } finally {
    await recClient.end()
    await recovered.close()
    recServer.close()
  }
})

test("IdleState v1 rejects unknown top-level keys and saves the unnamed prepared statement", () => {
  const cluster = new Cluster(new Database(), "postgres")
  const badCheckpoint = JSON.stringify({
    version: 1,
    database: "postgres",
    pid: 1,
    secret: 123,
    user: "postgres",
    settings: [],
    removed: [],
    defaults: [],
    prepared: [],
    sequences: [],
    last: null,
    futureField: "nope",
  })
  const fakeSocket = {
    on() {},
    write() {},
    end() {},
    destroy() {},
  }
  expect(
    () =>
      new Connection(fakeSocket as never, cluster, {
        serverVersion: "16.0",
        parameters: {},
        faults: {},
        sleep: { resume: badCheckpoint, idle() {} },
      }),
  ).toThrow("Invalid wire checkpoint")

  const checkpoints: string[] = []
  const listeners = new Map<string, (chunk: Uint8Array) => void>()
  const socket = {
    on(event: string, fn: (chunk: Uint8Array) => void) {
      listeners.set(event, fn)
    },
    write() {},
    end() {},
    destroy() {},
  }
  const conn = new Connection(socket as never, cluster, {
    serverVersion: "16.0",
    parameters: {},
    faults: {},
    sleep: { idle: (cp) => void checkpoints.push(cp) },
  })
  // Nearly every driver leaves an unnamed statement behind: it must be saved, not pin the session.
  ;(conn as unknown as { started: boolean; prepared: Map<string, unknown>; saveIdle: (h: { idle(c: string): void }) => void }).started = true
  ;(conn as unknown as { frames: { resume(): void } }).frames.resume()
  ;(conn as unknown as { prepared: Map<string, unknown> }).prepared.set("", { name: "", sql: "SELECT 1" })
  ;(conn as unknown as { saveIdle: (h: { idle(c: string): void }) => void }).saveIdle({
    idle: (cp) => void checkpoints.push(cp),
  })
  expect(checkpoints).toHaveLength(1)
  expect(JSON.parse(checkpoints[0]!).prepared).toEqual([{ name: "", sql: "SELECT 1" }])
})
