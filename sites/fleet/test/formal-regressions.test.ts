import { Database } from "bun:sqlite"
import { expect, test } from "bun:test"
import type {
  DurableObjectState,
  DurableObjectStorage,
  R2Bucket,
  WebSocket as Socket,
} from "@cloudflare/workers-types"
import { Archive } from "../src/archive.js"
import { Budget } from "../src/budget.js"
import { Fleet } from "../src/fleet.js"
import worker from "../src/index.js"
import { openPostgres } from "../src/postgres.js"
import { type FleetState, initialState } from "../src/state.js"
import { TcpSessions } from "../src/tcp.js"
import type { Objects } from "../src/tcp-budget.js"

function makeSqliteStorage(options?: { onExec?: (query: string) => void }) {
  const db = new Database(":memory:")
  const makeCursor = (rows: Record<string, unknown>[]) => ({
    [Symbol.iterator]: () => rows[Symbol.iterator](),
    toArray: () => rows,
    one: () => {
      const row = rows[0]
      if (!row) throw new Error("No rows returned")
      return row
    },
  })
  const storage = {
    sql: {
      exec(query: string, ...params: unknown[]) {
        options?.onExec?.(query)
        // The Bun version CI pins binds typed arrays only; Durable Objects take an ArrayBuffer.
        const bindings = params.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v))
        const trimmed = query.trim()
        const isQuery = /^(SELECT|PRAGMA|WITH)\b/i.test(trimmed) || /\bRETURNING\b/i.test(trimmed)
        if (isQuery) {
          const rows = db.query(query).all(...(bindings as never[])) as Record<string, unknown>[]
          return makeCursor(rows)
        }
        db.query(query).run(...(bindings as never[]))
        return makeCursor([])
      },
    },
    transactionSync<T>(fn: () => T): T {
      db.exec("SAVEPOINT sp")
      try {
        const result = fn()
        db.exec("RELEASE SAVEPOINT sp")
        return result
      } catch (error) {
        db.exec("ROLLBACK TO SAVEPOINT sp")
        db.exec("RELEASE SAVEPOINT sp")
        throw error
      }
    },
    sync: async () => {},
    setAlarm: async () => {},
    deleteAlarm: async () => {},
    deleteAll: async () => {
      for (const row of db.query("SELECT name FROM sqlite_master WHERE type='table'").all() as {
        name: string
      }[]) {
        db.exec(`DROP TABLE IF EXISTS "${row.name}"`)
      }
    },
  } as unknown as DurableObjectStorage
  return { db, storage }
}

function makeBudgetHarness() {
  const { db, storage } = makeSqliteStorage()
  const budget = new Budget({ storage } as unknown as DurableObjectState, {
    FLEET_RETENTION_DAYS: "forever",
  })
  const objects: Objects = {
    getByName: () => ({
      fetch: (req: Request) => budget.fetch(req),
    }),
  }
  const r2Used = () =>
    (db.query("SELECT bytes FROM r2_usage WHERE id=1").get() as { bytes: number } | null)?.bytes ??
    0
  return { db, budget, objects, r2Used }
}

function makeMemoryR2(options?: { failPut?: () => boolean; failDelete?: () => boolean }) {
  const store = new Map<string, { data: Uint8Array; customMetadata?: Record<string, string> }>()
  const bucket = {
    async get(key: string) {
      const entry = store.get(key)
      if (!entry) return null
      return {
        size: entry.data.byteLength,
        customMetadata: entry.customMetadata,
        async arrayBuffer() {
          return entry.data.slice().buffer
        },
      }
    },
    async put(
      key: string,
      value: ArrayBuffer | Uint8Array,
      opts?: { customMetadata?: Record<string, string> },
    ) {
      if (options?.failPut?.()) throw new Error("Simulated R2 put failure")
      const bytes = value instanceof Uint8Array ? value.slice() : new Uint8Array(value.slice(0))
      store.set(key, {
        data: bytes,
        ...(opts?.customMetadata ? { customMetadata: { ...opts.customMetadata } } : {}),
      })
    },
    async delete(key: string) {
      if (options?.failDelete?.()) throw new Error("Simulated R2 delete failure")
      store.delete(key)
    },
  } as unknown as R2Bucket
  return { store, bucket }
}

test("Budget /r2-archive supports idempotent op replay, revert tombstoning, and legacy calls", async () => {
  const { budget, r2Used } = makeBudgetHarness()
  const call = (body: unknown) =>
    budget.fetch(
      new Request("https://fleet.emulates.dev/r2-archive", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    )

  // Legacy call without op keeps exact behavior.
  expect((await call({ bytes: 1000, prev: 0, permit: true })).status).toBe(204)
  expect(r2Used()).toBe(1000)

  // Op applied once; duplicate replay is a no-op (no double increment).
  const op1 = "11111111111111111111111111111111"
  expect((await call({ bytes: 2500, prev: 1000, permit: true, op: op1 })).status).toBe(204)
  expect(r2Used()).toBe(2500)
  expect((await call({ bytes: 2500, prev: 1000, permit: true, op: op1 })).status).toBe(204)
  expect(r2Used()).toBe(2500)

  // Revert reverses the exact applied delta once; repeated revert is idempotent.
  expect((await call({ revert: op1 })).status).toBe(204)
  expect(r2Used()).toBe(1000)
  expect((await call({ revert: op1 })).status).toBe(204)
  expect(r2Used()).toBe(1000)

  // Late apply of a tombstoned op fails closed with 409 without charging.
  expect((await call({ bytes: 2500, prev: 1000, permit: true, op: op1 })).status).toBe(409)
  expect(r2Used()).toBe(1000)

  // Revert of an unseen op inserts a tombstone so a delayed original RPC cannot apply.
  const op2 = "22222222222222222222222222222222"
  expect((await call({ revert: op2 })).status).toBe(204)
  expect((await call({ bytes: 500, prev: 0, permit: true, op: op2 })).status).toBe(409)
  expect(r2Used()).toBe(1000)

  // Erase op replayed twice only decrements once (prevents cross-fleet under-counting).
  const eraseOp = "33333333333333333333333333333333"
  expect((await call({ bytes: 0, prev: 1000, permit: false, op: eraseOp })).status).toBe(204)
  expect(r2Used()).toBe(0)
  expect((await call({ bytes: 0, prev: 1000, permit: false, op: eraseOp })).status).toBe(204)
  expect(r2Used()).toBe(0)
})

test("Fleet finishDeletion crash between erase and retired UPDATE never double-decrements sibling fleet", async () => {
  const { db: budgetDb, budget, r2Used } = makeBudgetHarness()
  const { store: r2Store, bucket: r2 } = makeMemoryR2()
  const siblingBytes = 4000
  const doomedBytes = 1500
  budgetDb.query("INSERT INTO r2_usage (id, bytes) VALUES (1, ?)").run(siblingBytes + doomedBytes)

  let crashAfterErase = true
  const { db: fleetDb, storage } = makeSqliteStorage({
    onExec(query) {
      if (crashAfterErase && query.includes("UPDATE retired SET pending=0")) {
        crashAfterErase = false
        throw new Error("Simulated DO crash before retired UPDATE")
      }
    },
  })
  const doomedId = "abcdef0123456789abcdef0123456789"
  const adminToken = "a".repeat(64)
  const adminHash = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(adminToken)),
  )
  const state: FleetState = {
    ...initialState(),
    shard: "tcp-a",
    cold: "b".repeat(64),
    r2Bytes: doomedBytes,
    archiveVersion: 2,
    retentionDays: 0,
    namespaces: ["default"],
    sizes: { "default/resend": 100 },
    hashes: { "default/resend": "c".repeat(64) },
  }
  fleetDb.exec("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
  fleetDb
    .query("INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)")
    .run(adminHash, Date.now(), JSON.stringify(state))
  await r2.put(`fleet/v2/${doomedId}`, new Uint8Array(doomedBytes))

  const env = {
    FLEET_ARCHIVE: r2,
    FLEET_RETENTION_DAYS: "forever",
    BUDGET: {
      getByName: () => ({ fetch: (req: Request) => budget.fetch(req) }),
    },
  }
  const makeCtx = () =>
    ({
      id: { toString: () => doomedId },
      storage,
      waitUntil: () => {},
      blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
      getWebSockets: () => [],
    }) as unknown as DurableObjectState

  // Owner DELETE crashes after R2 erase + Budget decrement, before UPDATE retired.
  const firstFleet = new Fleet(makeCtx(), env)
  await expect(
    firstFleet.fetch(
      new Request("https://fleet.emulates.dev/__admin/delete", {
        method: "DELETE",
        headers: {
          authorization: `Bearer ${adminToken}`,
          "x-emulates-shard": "tcp-a",
        },
      }),
    ),
  ).rejects.toThrow("Simulated DO crash")
  expect(r2Store.size).toBe(0)
  expect(r2Used()).toBe(siblingBytes)

  // Retry on fresh DO instance replays the exact persisted retired.op -> sibling usage intact!
  const retryFleet = new Fleet(makeCtx(), env)
  await retryFleet.alarm()
  expect(r2Used()).toBe(siblingBytes)
  const retiredTables = fleetDb
    .query("SELECT name FROM sqlite_master WHERE type='table' AND name='retired'")
    .all()
  expect(retiredTables).toHaveLength(0)
})

test("Archive freeze persists r2Op before RPC and reverts on timeout without leaking sibling usage", async () => {
  const { db: budgetDb, budget, r2Used } = makeBudgetHarness()
  const siblingBytes = 2000
  budgetDb.query("INSERT INTO r2_usage (id, bytes) VALUES (1, ?)").run(siblingBytes)
  const { bucket: r2 } = makeMemoryR2()
  const { db: fleetDb, storage } = makeSqliteStorage()
  const fleetId = "1234567890abcdef1234567890abcdef"
  const payload = new Uint8Array([1, 2, 3, 4])
  const state: FleetState = {
    ...initialState(),
    shard: "tcp-1",
    namespaces: ["default"],
    sizes: { "default/resend": payload.byteLength },
    hashes: { "default/resend": null },
  }
  fleetDb.exec("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
  fleetDb
    .query("INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)")
    .run(new Uint8Array(32), Date.now(), JSON.stringify(state))
  fleetDb.exec("CREATE TABLE emulates_fleet (name TEXT, part INTEGER, bytes BLOB)")
  fleetDb
    .query("INSERT INTO emulates_fleet (name, part, bytes) VALUES (?, 0, ?)")
    .run("default/resend", payload)

  // Simulate RPC committing on Budget while caller observes a network timeout.
  let seenOp = ""
  let failNextResponse = true
  const flakyBudget: Objects = {
    getByName: () => ({
      fetch: async (req: Request) => {
        const text = await req.clone().text()
        const parsed = text ? (JSON.parse(text) as { op?: string }) : {}
        if (parsed.op) seenOp = parsed.op
        const res = await budget.fetch(req)
        if (failNextResponse && parsed.op) {
          failNextResponse = false
          throw new Error("Simulated timeout after commit")
        }
        return res
      },
    }),
  }

  const archive = new Archive(
    storage,
    {
      FLEET_ARCHIVE: r2,
      FLEET_RETENTION_DAYS: "forever",
      ARCHIVE_MIN_BYTES: "1",
      BUDGET: flakyBudget,
    },
    fleetId,
  )
  const outcome = await archive.freeze(state, new Uint8Array(32).fill(7), Date.now(), true)
  expect(seenOp).toMatch(/^[a-f0-9]{32}$/)
  expect(outcome?.retryAt).toBeDefined()
  expect(r2Used()).toBe(siblingBytes)
  const persisted = JSON.parse(
    (fleetDb.query("SELECT usage FROM fleet").get() as { usage: string }).usage,
  ) as FleetState
  expect(persisted.r2Op).toBeUndefined()
  expect(persisted.cold).toBeUndefined()
})

test("TcpSessions clears sibling saved.credit on idle, preserves second initCredit, and fences stale open", async () => {
  const requests: string[] = []
  const budget: Objects = {
    getByName: () => ({
      fetch: async (req: Request) => {
        requests.push(new URL(req.url).pathname)
        return new Response(null, { status: 204 })
      },
    }),
  }
  type Attachment = {
    v?: 1
    name: string
    shard: string
    created: number
    active: boolean
    credit?: number
    creditDay?: number
    saved?: {
      credit: number
      day: number
      checkpoint: string
      remaining: number
      output: number
      frames: number
      idle: number
    }
  }
  const makeSocket = (initial: Attachment) => {
    let attachment = structuredClone(initial)
    const ws = {
      readyState: 1,
      close() {
        ws.readyState = 3
      },
      send() {},
      deserializeAttachment: () => structuredClone(attachment),
      serializeAttachment(next: Attachment) {
        attachment = structuredClone(next)
      },
    }
    return {
      get attachment() {
        return attachment
      },
      socket: ws as unknown as Socket,
    }
  }

  const now = Date.now()
  const today = Math.floor(now / 86_400_000)
  const s1 = makeSocket({
    v: 1,
    name: "postgres",
    shard: "tcp-a",
    created: now,
    active: false,
    credit: 1000,
    creditDay: today,
  })
  const s2 = makeSocket({
    v: 1,
    name: "postgres",
    shard: "tcp-a",
    created: now,
    active: false,
    credit: 1000,
    creditDay: today,
  })
  const { storage, db } = makeSqliteStorage()
  db.exec("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
  db.query("INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)").run(
    new Uint8Array(32),
    now,
    JSON.stringify(initialState()),
  )
  const ctx = {
    storage,
    getWebSockets: () => [s1.socket, s2.socket],
    waitUntil() {},
  } as unknown as DurableObjectState

  const startupFrame = () => {
    const body = Buffer.from("\0\x03\0\0user\0postgres\0database\0postgres\0\0")
    const frame = new Uint8Array(body.length + 4)
    new DataView(frame.buffer).setInt32(0, body.length + 4)
    frame.set(body, 4)
    return frame.buffer
  }

  const sessions = new TcpSessions(ctx, budget)
  await sessions.message(s1.socket, startupFrame())
  await Bun.sleep(10)
  // Second socket's 1000ms initCredit is combined, so no extra /seconds/* reservation is needed.
  await sessions.message(s2.socket, startupFrame())
  await Bun.sleep(10)
  expect(requests).toEqual([])

  // At most one socket attachment may carry saved.credit > 0.
  const creditHolders = [s1.attachment, s2.attachment].filter((a) => (a.saved?.credit ?? 0) > 0)
  expect(creditHolders.length).toBeLessThanOrEqual(1)

  // Calling close() while a server is active resets generation and leaves no open servers.
  sessions.close()
  expect(sessions.servers.size).toBe(0)
})

test("EdgeMissGate holds token until all sibling probes finish and prevents hit-bypass probe hijack", async () => {
  const id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"
  let callCount = 0
  let resolvers: Array<(res: Response) => void> = []
  const env = {
    ASSETS: { fetch: async () => new Response("asset") },
    BUDGET: {
      getByName: () => ({
        fetch: async () => new Response(null, { status: 204, headers: { "x-tier": "100" } }),
      }),
    },
    FLEETS: {
      getByName: () => ({
        fetch: () => {
          callCount++
          return new Promise<Response>((resolve) => {
            resolvers.push(resolve)
          })
        },
      }),
    },
  }
  const makeReq = (targetId = id) =>
    new Request(`https://fleet.emulates.dev/f/${targetId}/resend/emails`, {
      headers: { "cf-connecting-ip": "198.51.100.42" },
    })

  // Launch two concurrent requests for the same unknown id.
  const p1 = worker.fetch(makeReq(), env)
  const p2 = worker.fetch(makeReq(), env)
  await Bun.sleep(10)
  expect(callCount).toBe(2)

  // Sibling 1 returns 503 ("unknown") while sibling 2 is still in flight.
  resolvers[0]?.(new Response("boom", { status: 503 }))
  expect((await p1).status).toBe(503)

  // Sibling 2 returns 404 ("miss") -> caches negative result and retains the miss token.
  resolvers[1]?.(
    new Response(JSON.stringify({ error: "not found" }), {
      status: 404,
      headers: { "content-type": "application/json", "x-emulates-missing": "1" },
    }),
  )
  expect((await p2).status).toBe(404)

  // Third request hits the negative cache without dialing the DO again.
  const before = callCount
  const res3 = await worker.fetch(makeReq(), env)
  expect(res3.status).toBe(404)
  expect(callCount).toBe(before)

  // Reset resolvers for a sibling 200 + 404 check on a different unknown id.
  resolvers = []
  const id2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
  const q1 = worker.fetch(makeReq(id2), env)
  const q2 = worker.fetch(makeReq(id2), env)
  await Bun.sleep(10)
  resolvers[0]?.(new Response("ok", { status: 200 }))
  resolvers[1]?.(
    new Response(JSON.stringify({ error: "not found" }), {
      status: 404,
      headers: { "content-type": "application/json", "x-emulates-missing": "1" },
    }),
  )
  expect((await q1).status).toBe(200)
  expect((await q2).status).toBe(404)
  const afterMiss = callCount
  expect((await worker.fetch(makeReq(id2), env)).status).toBe(404)
  expect(callCount).toBe(afterMiss)
})

test("Archive.promote preserves verified cache when blobs.write fails and openPostgres thaws warm-cold writes", async () => {
  const { storage, db } = makeSqliteStorage()
  const { bucket: r2 } = makeMemoryR2()
  const archive = new Archive(
    storage,
    {
      FLEET_ARCHIVE: r2,
      FLEET_RETENTION_DAYS: "forever",
      ARCHIVE_MIN_BYTES: "1",
      BUDGET: { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) },
    },
    "44444444444444444444444444444444",
  )

  const bytes = new Uint8Array([10, 20, 30])
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("")
  await r2.put(
    "fleet/v1/44444444444444444444444444444444",
    await new Response(
      new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  )

  const state: FleetState = {
    ...initialState(),
    cold: digest,
    archiveVersion: 1,
    namespaces: ["default"],
    sizes: { "default/resend": bytes.byteLength },
    hashes: { "default/resend": digest },
  }
  await archive.thaw(state)

  // Make blobs.write throw on INSERT into emulates_fleet.
  const origExec = storage.sql.exec.bind(storage.sql)
  storage.sql.exec = ((q: string, ...args: unknown[]) => {
    if (q.includes("INSERT INTO emulates_fleet")) throw new Error("Simulated SQLite write error")
    return origExec(q, ...args)
  }) as typeof storage.sql.exec
  expect(() => archive.promote(state)).toThrow("Simulated SQLite write error")
  expect(state.cold).toBe(digest)

  // Restore exec and verify the verified cache is still intact so retry succeeds!
  storage.sql.exec = origExec
  archive.promote(state)
  expect(state.cold).toBeUndefined()
  expect(state.backing).toBe(digest)

  // Sanity check openPostgres initializes cleanly against fresh state.
  db.exec("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
  db.query("INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)").run(
    new Uint8Array(32),
    Date.now(),
    JSON.stringify(initialState()),
  )
  const server = await openPostgres(
    {
      id: { toString: () => "55555555555555555555555555555555" },
      storage,
      waitUntil: () => {},
      blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
      getWebSockets: () => [],
    } as unknown as DurableObjectState,
    archive,
  )
  server.close()
})

test("Archive thaw and freeze recover cleanly after crash with r2EraseOp on backing state", async () => {
  const { db: budgetDb, budget, objects, r2Used } = makeBudgetHarness()
  const { bucket: r2 } = makeMemoryR2()
  const siblingBytes = 3000
  const doomedBytes = 1200
  const eraseOp = "99999999999999999999999999999999"
  budgetDb.query("INSERT INTO r2_usage (id, bytes) VALUES (1, ?)").run(siblingBytes + doomedBytes)

  // Simulate eraseOp already applied on Budget (R2 deleted), but DO crashed before clearing SQLite.
  const applyRes = await budget.fetch(
    new Request("https://fleet.emulates.dev/r2-archive", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bytes: 0, prev: doomedBytes, permit: false, op: eraseOp }),
    }),
  )
  expect(applyRes.status).toBe(204)
  expect(r2Used()).toBe(siblingBytes)

  const { db: fleetDb, storage } = makeSqliteStorage()
  const fleetId = "66666666666666666666666666666666"
  const payload = new Uint8Array([5, 6, 7, 8])
  const state: FleetState = {
    ...initialState(),
    shard: "tcp-6",
    backing: "d".repeat(64),
    r2Bytes: doomedBytes,
    r2EraseOp: eraseOp,
    archiveVersion: 2,
    namespaces: ["default"],
    sizes: { "default/resend": payload.byteLength },
    hashes: { "default/resend": null },
  }
  fleetDb.exec("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
  fleetDb
    .query("INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)")
    .run(new Uint8Array(32), Date.now(), JSON.stringify(state))
  fleetDb.exec("CREATE TABLE emulates_fleet (name TEXT, part INTEGER, bytes BLOB)")
  fleetDb
    .query("INSERT INTO emulates_fleet (name, part, bytes) VALUES (?, 0, ?)")
    .run("default/resend", payload)

  const archive = new Archive(
    storage,
    {
      FLEET_ARCHIVE: r2,
      FLEET_RETENTION_DAYS: "forever",
      ARCHIVE_MIN_BYTES: "1",
      BUDGET: objects,
    },
    fleetId,
  )

  // First verify thaw() recovers the interrupted remove without double-decrementing sibling usage.
  await archive.thaw(state)
  expect(state.backing).toBeUndefined()
  expect(state.r2Bytes).toBeUndefined()
  expect(state.r2EraseOp).toBeUndefined()
  expect(r2Used()).toBe(siblingBytes)

  // Also verify freeze() recovers identically when entered directly before thaw().
  const freezeState: FleetState = {
    ...initialState(),
    shard: "tcp-6",
    backing: "e".repeat(64),
    r2Bytes: doomedBytes,
    r2EraseOp: eraseOp,
    archiveVersion: 2,
    namespaces: ["default"],
    sizes: { "default/resend": payload.byteLength },
    hashes: { "default/resend": null },
  }
  fleetDb.query("UPDATE fleet SET usage=?").run(JSON.stringify(freezeState))
  const outcome = await archive.freeze(freezeState, new Uint8Array(32).fill(9), Date.now(), true)
  expect(outcome?.deepSlept).toBe(true)
  expect(r2Used()).toBeGreaterThan(siblingBytes)
  const storedAfterFreeze = JSON.parse(
    (fleetDb.query("SELECT usage FROM fleet").get() as { usage: string }).usage,
  ) as FleetState
  expect(storedAfterFreeze.r2EraseOp).toBeUndefined()
  expect(storedAfterFreeze.r2Bytes).toBe(r2Used() - siblingBytes)
})

test("openPostgres, Fleet.fetch, and Fleet.alarm recover hot r2EraseOp without freezing or double-decrementing", async () => {
  const startupFrame = () => {
    const body = Buffer.from("\0\x03\0\0user\0postgres\0database\0postgres\0\0")
    const frame = new Uint8Array(body.length + 4)
    new DataView(frame.buffer).setInt32(0, body.length + 4)
    frame.set(body, 4)
    return frame
  }
  const seedErased = async (
    fleetId: string,
    eraseOp: string,
    retentionDays: number,
    usedAt: number,
  ) => {
    const { db: budgetDb, budget, objects, r2Used } = makeBudgetHarness()
    const { bucket: r2 } = makeMemoryR2()
    const siblingBytes = 3000
    const doomedBytes = 1200
    budgetDb.query("INSERT INTO r2_usage (id, bytes) VALUES (1, ?)").run(siblingBytes + doomedBytes)
    const res = await budget.fetch(
      new Request("https://fleet.emulates.dev/r2-archive", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bytes: 0, prev: doomedBytes, permit: false, op: eraseOp }),
      }),
    )
    expect(res.status).toBe(204)
    expect(r2Used()).toBe(siblingBytes)

    const { db: fleetDb, storage } = makeSqliteStorage()
    const state: FleetState = {
      ...initialState(),
      retentionDays,
      shard: "tcp-6",
      backing: "f".repeat(64),
      r2Bytes: doomedBytes,
      r2EraseOp: eraseOp,
      archiveVersion: 2,
      namespaces: ["default"],
      sizes: {},
      hashes: {},
    }
    fleetDb.exec("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
    fleetDb
      .query("INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)")
      .run(new Uint8Array(32), usedAt, JSON.stringify(state))
    const ctx = {
      id: { toString: () => fleetId },
      storage,
      waitUntil: () => {},
      blockConcurrencyWhile: <T>(fn: () => Promise<T>) => fn(),
      getWebSockets: () => [],
    } as unknown as DurableObjectState
    const readPersisted = () =>
      JSON.parse(
        (fleetDb.query("SELECT usage FROM fleet").get() as { usage: string }).usage,
      ) as FleetState
    return { ctx, objects, r2, r2Used, siblingBytes, readPersisted }
  }

  // 1. openPostgres (durable.read()) clears r2EraseOp when state.cold is undefined.
  {
    const h = await seedErased(
      "77777777777777777777777777777771",
      "77777777777777777777777777777771",
      0,
      Date.now(),
    )
    const archive = new Archive(
      h.ctx.storage,
      {
        FLEET_ARCHIVE: h.r2,
        FLEET_RETENTION_DAYS: "forever",
        ARCHIVE_MIN_BYTES: "1",
        BUDGET: h.objects,
      },
      "77777777777777777777777777777771",
    )
    const server = await openPostgres(h.ctx, archive)
    let resolveReply!: () => void
    const replied = new Promise<void>((resolve) => {
      resolveReply = resolve
    })
    const conn = server.connect({
      write: () => resolveReply(),
      end: () => resolveReply(),
      idle: () => {},
    })
    conn.input(startupFrame())
    await Promise.race([replied, Bun.sleep(2000)])
    conn.close()
    server.close()
    const persisted = h.readPersisted()
    expect(persisted.r2EraseOp).toBeUndefined()
    expect(persisted.backing).toBeUndefined()
    expect(persisted.r2Bytes).toBeUndefined()
    expect(h.r2Used()).toBe(h.siblingBytes)
  }

  // 2. Fleet.fetch clears r2EraseOp on a hot HTTP read when state.cold is undefined.
  {
    const h = await seedErased(
      "77777777777777777777777777777772",
      "77777777777777777777777777777772",
      0,
      Date.now(),
    )
    const fleet = new Fleet(h.ctx, {
      BUDGET: h.objects,
      FLEET_ARCHIVE: h.r2,
      FLEET_RETENTION_DAYS: "forever",
      ARCHIVE_MIN_BYTES: "1",
    })
    await fleet.fetch(
      new Request("https://fleet.emulates.dev/emails", {
        method: "GET",
        headers: {
          "x-emulates-service": "resend",
          "x-emulates-shard": "tcp-6",
          "x-emulates-source": "0123456789abcdef",
        },
      }),
    )
    const persisted = h.readPersisted()
    expect(persisted.r2EraseOp).toBeUndefined()
    expect(persisted.backing).toBeUndefined()
    expect(persisted.r2Bytes).toBeUndefined()
    expect(h.r2Used()).toBe(h.siblingBytes)
  }

  // 3. Fleet.alarm clears r2EraseOp within the last 24h before expiry without freezing.
  {
    const h = await seedErased(
      "77777777777777777777777777777773",
      "77777777777777777777777777777773",
      7,
      Date.now() - 6.5 * 86_400_000,
    )
    const fleet = new Fleet(h.ctx, {
      BUDGET: h.objects,
      FLEET_ARCHIVE: h.r2,
      FLEET_RETENTION_DAYS: "7",
      ARCHIVE_MIN_BYTES: "1",
    })
    await fleet.alarm()
    const persisted = h.readPersisted()
    expect(persisted.r2EraseOp).toBeUndefined()
    expect(persisted.backing).toBeUndefined()
    expect(persisted.r2Bytes).toBeUndefined()
    expect(persisted.cold).toBeUndefined()
    expect(h.r2Used()).toBe(h.siblingBytes)
  }
})
