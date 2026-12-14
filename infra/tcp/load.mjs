// Local-only, with the real TLS relay, Wrangler, SQLite and node-postgres.
import assert from "node:assert/strict"
import { Socket } from "node:net"
import pg from "pg"
import { startRelay } from "./local-relay.mjs"

assert(process.env.LOCAL_GATEWAY_DIR)
const relay = await startRelay(18782)
const clients = []
const urls = []
const http = []
const base = "https://127.0.0.1:18782"
const count = Number(process.env.LOAD_FLEETS ?? 10)
assert(Number.isInteger(count) && count > 0 && count <= 10)
const pool = Number(process.env.LOAD_POOL ?? 2)
assert(Number.isInteger(pool) && pool > 0 && pool <= 3)
class LocalSocket extends Socket {
  constructor(ip) {
    super()
    this.ip = ip
  }
  connect(port, host, callback) {
    assert.equal(host, "127.0.0.1")
    return super.connect({ port, host, localAddress: this.ip }, callback)
  }
}
async function measure(label, workers, rounds, run) {
  const samples = []
  const start = performance.now()
  await Promise.all(
    workers.map(async (item, index) => {
      for (let i = 0; i < rounds; i++) {
        const then = performance.now()
        await run(item, index, i)
        samples.push(performance.now() - then)
      }
    }),
  )
  const ms = performance.now() - start
  samples.sort((a, b) => a - b)
  const p = (q) => +samples[Math.ceil(samples.length * q) - 1].toFixed(2)
  console.log(
    JSON.stringify({
      label,
      concurrency: workers.length,
      operations: samples.length,
      ms: Math.round(ms),
      perSecond: Math.round((samples.length * 1000) / ms),
      p50ms: p(0.5),
      p95ms: p(0.95),
      p99ms: p(0.99),
    }),
  )
}
try {
  for (let i = 0; i < count; i++) {
    const response = await fetch(base + "/v1/fleets", { method: "POST", redirect: "error" })
    assert.equal(response.status, 201)
    const fleet = await response.json()
    const url = new URL(fleet.databaseUrl)
    url.hostname = "127.0.0.1"
    url.port = String(relay.port)
    urls.push(url.href)
    http.push(base + new URL(fleet.urls.resend).pathname + "/emails")
  }
  await measure("HTTP list", http, 80, async (url) => {
    const result = await fetch(url, {
      headers: { authorization: "Bearer re_test" },
      redirect: "error",
    })
    assert.equal(result.status, 200)
    await result.arrayBuffer()
  })
  const indexes = Array.from({ length: count * pool }, (_, i) => i)
  await measure("cold connect", indexes, 1, async (i) => {
    const client = new pg.Client({
      connectionString: urls[i % count],
      stream: new LocalSocket("127.0.0." + (2 + (i % count))),
      connectionTimeoutMillis: 12000,
      query_timeout: 12000,
    })
    clients[i] = client
    await client.connect()
  })
  await measure("setup", clients.slice(0, count), 1, (c) =>
    c.query("create table notes(id int primary key, body text)"),
  )
  await measure("read", clients, 100, async (c, i) => {
    const result = await c.query("select $1::int as n", [i])
    assert.equal(result.rows[0].n, i)
  })
  await measure("commit", clients, 10, (c, i, n) =>
    c.query("insert into notes values($1,$2)", [i * 100 + n, "x".repeat(64)]),
  )
  await measure("table read", clients, 50, async (c) => {
    const result = await c.query("select count(*) as n from notes")
    assert.equal(Number(result.rows[0].n), pool * 10)
  })
} finally {
  await Promise.allSettled(clients.map((c) => c.end()))
  relay.close()
}
