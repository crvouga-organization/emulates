// Run with Bun against a disposable SQLite database, never a hosted fleet.
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import type { DurableObjectState } from "@cloudflare/workers-types"
import { Archive, type ArchiveEnv } from "../src/archive.js"
import { openPostgres } from "../src/postgres.js"
import { initialState } from "../src/state.js"

const db = new Database(":memory:")
db.run("CREATE TABLE fleet(usage TEXT,usedAt INTEGER)")
db.run("INSERT INTO fleet VALUES(?,0)", [
  JSON.stringify({ ...initialState(), namespaces: ["default"] }),
])
let bound = 0,
  writes = 0
const ctx = {
  waitUntil() {},
  storage: {
    async sync() {},
    async setAlarm() {},
    transactionSync(fn: () => void) {
      return db.transaction(fn)()
    },
    sql: {
      exec(sql: string, ...args: (string | number | ArrayBuffer)[]) {
        for (const a of args) if (typeof a === "object") bound += a.byteLength
        const rows = db
          .query(sql)
          .all(...args.map((v) => (typeof v === "object" ? new Uint8Array(v) : v)))
        if (/^(INSERT|UPDATE|DELETE)/.test(sql))
          writes += Number((db.query("select changes() n").get() as { n: number }).n)
        return Object.assign(rows, { one: () => rows[0], toArray: () => rows })
      },
    },
  },
} as unknown as DurableObjectState
function packet(sql?: string) {
  const body = Buffer.from(
    sql === undefined ? "\0\x03\0\0user\0postgres\0database\0postgres\0\0" : `${sql}\0`,
  )
  const frame = Buffer.alloc(body.length + (sql === undefined ? 4 : 5))
  if (sql !== undefined) frame[0] = 81
  frame.writeInt32BE(body.length + 4, sql === undefined ? 0 : 1)
  body.copy(frame, frame.length - body.length)
  return frame
}
async function connect(archive?: Archive) {
  const server = await openPostgres(ctx, archive)
  let done: ((b: Buffer) => void) | undefined
  let buf = Buffer.alloc(0)
  let pos = 0
  const finish = () => {
    if (!done || !buf.length) return
    const out = buf
    buf = Buffer.alloc(0)
    pos = 0
    const cb = done
    done = undefined
    cb(out)
  }
  const peer = server.connect({
    write(b) {
      buf = Buffer.concat([buf, Buffer.from(b)])
      while (pos + 5 <= buf.length) {
        const type = buf[pos]
        const len = buf.readInt32BE(pos + 1)
        if (pos + 1 + len > buf.length) break
        pos += 1 + len
        if (type === 90) {
          finish()
          break
        }
      }
    },
    idle() {
      finish()
    },
    end() {
      finish()
    },
  })
  async function query(sql?: string) {
    buf = Buffer.alloc(0)
    pos = 0
    const data = await new Promise<Buffer>((resolve) => {
      done = resolve
      peer.input(packet(sql))
    })
    for (let i = 0; i < data.length; i += 1 + data.readInt32BE(i + 1))
      if (data[i] === 69) throw Error(data.toString())
    return data
  }
  await query()
  return {
    query,
    close() {
      peer.close()
      server.close()
    },
  }
}
const rows = Number(process.argv[2] ?? 1000)
const count = Number(process.argv[3] ?? 50)
const regression = process.argv.includes("--regression")
if (regression) {
  const start = performance.now()
  const cpu = process.cpuUsage()
  let responseBytes = 0
  for (let i = 0; i < 100; i++) {
    const empty = await connect()
    for (let j = 0; j < 100; j++) responseBytes += (await empty.query("select 1")).length
    empty.close()
  }
  const usage = process.cpuUsage(cpu)
  console.log({
    emptyOpens: 100,
    reads: 10000,
    responseBytes,
    bound,
    writes,
    elapsedMs: Math.round(performance.now() - start),
    cpuMs: Math.round((usage.user + usage.system) / 1000),
    peakRssKiB: process.resourceUsage().maxRSS,
  })
  assert.equal(bound, 0)
  assert.equal(writes, 0)
  assert(responseBytes <= 800000)
  const boundary = await connect()
  for (const size of [255, 256, 257, 2047, 2048, 2049, 65536]) {
    const result = await boundary.query(`select repeat('r',${size})`)
    assert(result.includes("r".repeat(size)))
  }
  boundary.close()
  assert.equal(writes, 0)
}
const client = await connect()
await client.query("create table t(id int primary key, value text)")
const varied = process.argv.includes("--varied")
const fixture = (i: number) =>
  [0, 1, 2, 3]
    .map((n) =>
      createHash("md5")
        .update(String(i * 4 + n))
        .digest("hex"),
    )
    .join("")
const value = varied
  ? [0, 1, 2, 3].map((n) => `md5((i*4+${n})::text)`).join(" || ")
  : "repeat('x',128) || i"
await client.query(`insert into t select i, ${value} from generate_series(1,${rows}) as g(i)`)
bound = writes = 0
const cpu = process.cpuUsage()
const start = performance.now()
for (let i = 0; i < count; i++) await client.query(`update t set value='changed-${i}' where id=1`)
const elapsed = performance.now() - start
const usage = process.cpuUsage(cpu)
client.close()
const writeStats = {
  rows,
  count,
  bound,
  writes,
  elapsedMs: Math.round(elapsed),
  cpuMs: Math.round((usage.user + usage.system) / 1000),
}
const recovery = performance.now()
const next = await connect()
assert((await next.query("select value from t where id=1")).includes(`changed-${count - 1}`))
assert(
  (await next.query(`select value from t where id=${rows}`)).includes(
    varied ? fixture(rows) : "x".repeat(128),
  ),
)
console.log({ ...writeStats, recoveryMs: Math.round(performance.now() - recovery) })
next.close()

// Count real gzip bytes and SQLite changes. Replace only the network
// and admission RPC so no cloud resources are required.
let puts = 0,
  gets = 0
let object: ArrayBuffer | undefined
const env = {
  ARCHIVE_MIN_BYTES: "1",
  BUDGET: { getByName: () => ({ fetch: async () => new Response(null, { status: 204 }) }) },
  FLEET_ARCHIVE: {
    async put(_: string, data: ArrayBuffer) {
      puts++
      object = data
    },
    async get() {
      gets++
      const data = object
      return data ? { size: data.byteLength, arrayBuffer: async () => data } : null
    },
    async delete() {
      object = undefined
    },
  },
} as unknown as ArchiveEnv
const archive = () => new Archive(ctx.storage, env, "fleet/v1/0123456789abcdef")
const index = () =>
  JSON.parse((db.query("SELECT usage FROM fleet").get() as { usage: string }).usage)
function allocatedBytes() {
  const row = db
    .query(
      "SELECT (page_count-freelist_count)*page_size AS n FROM pragma_page_count,pragma_freelist_count,pragma_page_size",
    )
    .get() as { n: number }
  return row.n
}
const beforeBytes = allocatedBytes()
const frozen = archive()
const beforeFreeze = index()
const rawSize = beforeFreeze.sizes["default/postgres"]
await frozen.freeze(beforeFreeze)
assert(object)
const compressed = object.byteLength
const afterBytes = allocatedBytes()
if (regression) {
  assert.equal(rows, 1000)
  assert.equal(count, 1000)
  // Leave headroom for schema changes, but catch a full image per mutation,
  // unbounded journals and local data accidentally retained after archival.
  assert(bound <= 4_000_000)
  // Every acknowledged commit is durable: one tail chunk row and the fleet row each,
  // plus periodic checkpoints. Never buffered, never a row per chunk of the image.
  assert(writes <= 2.5 * count)
  assert(compressed <= 25000)
  assert(afterBytes <= 16384)
}
bound = writes = 0
const wakes = performance.now()
for (let i = 0; i < 10; i++) {
  const fresh = archive()
  const read = await connect(fresh)
  assert((await read.query("select value from t where id=1")).includes(`changed-${count - 1}`))
  read.close()
  await fresh.freeze(index())
}
assert.equal(puts, 1)
assert.equal(gets, 11)
assert.equal(writes, 0)
assert.equal(bound, 0)
console.log({
  rawSize,
  compressed,
  puts,
  gets,
  beforeBytes,
  afterBytes,
  readOnlyWakes: 10,
  sqliteChanges: writes,
  readOnlyMs: Math.round(performance.now() - wakes),
})
const writable = await connect(archive())
await writable.query("update t set value='promoted' where id=1")
writable.close()
const durable = await connect()
assert((await durable.query("select value from t where id=1")).includes("promoted"))
durable.close()
assert(!index().cold)

// Crash boundary checks are outside the timed workload. Abort the index
// update after writing a delta: the commit must be refused, never acknowledged,
// and a reopen with no warm engine state must hold only acknowledged commits.
if (rows >= 1000) {
  const run = await connect()
  await run.query("update t set value='committed' where id=1")
  db.run(
    "CREATE TRIGGER reject BEFORE UPDATE ON fleet BEGIN SELECT RAISE(ABORT,'disk failure'); END",
  )
  await assert.rejects(run.query("update t set value='uncommitted' where id=1"))
  run.close()
  db.run("DROP TRIGGER reject")
  const restored = await connect()
  assert((await restored.query("select value from t where id=1")).includes("committed"))
  assert(!(await restored.query("select value from t where id=1")).includes("uncommitted"))
  restored.close()
  db.run(
    "UPDATE emulates_fleet SET bytes=zeroblob(length(bytes)) WHERE part=(SELECT max(part) FROM emulates_fleet)",
  )
  await assert.rejects(connect())
}
db.close()
