import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, writeFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import pg from "pg"
import WebSocket from "ws"
import { startRelay } from "./local-relay.mjs"

const dir = process.env.LOCAL_GATEWAY_DIR
const origin = dir ? "https://127.0.0.1:18782" : "https://fleet.mockingbird.codes"
const api = `${origin}/v1/fleets`
const local = dir ? await startRelay(18782) : null
const fleets = []
const pools = new Set()
const send = (url, init) =>
  fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10000) })
async function create() {
  const response = await send(api, { method: "POST" })
  assert.equal(response.status, 201)
  const fleet = await response.json()
  fleets.push(fleet)
  assert(fleet.databaseUrl)
  assert.equal(fleet.tcpUrls.postgres, fleet.databaseUrl)
  const url = new URL(fleet.databaseUrl)
  assert.equal(url.hostname, "db.mockingbird.codes")
  assert.equal(url.searchParams.get("sslmode"), "verify-full")
  if (local) {
    url.hostname = "127.0.0.1"
    url.port = String(local.port)
  }
  return url.href
}
function connect(connectionString) {
  const pool = new pg.Pool({
    connectionString,
    connectionTimeoutMillis: 10000,
    query_timeout: 12000,
    max: 3,
  })
  pool.on("error", () => {})
  pools.add(pool)
  return pool
}
async function admin(fleet, action) {
  const response = await send(`${api}/${fleet.id}${action}`, {
    method: action ? "POST" : "DELETE",
    headers: { authorization: `Bearer ${fleet.adminToken}` },
  })
  assert.equal(response.status, 200)
}
async function close(pool) {
  await pool.end()
  pools.delete(pool)
}
async function run() {
  if (local) {
    const probe = spawn(
      "openssl",
      [
        "s_client",
        "-starttls",
        "postgres",
        "-connect",
        `127.0.0.1:${local.port}`,
        "-servername",
        "localhost",
        "-verify_hostname",
        "localhost",
        "-CAfile",
        `${dir}/fullchain.pem`,
        "-verify_return_error",
        "-brief",
      ],
      { timeout: 10000, stdio: "ignore" },
    )
    assert.equal((await once(probe, "exit"))[0], 0)
  }
  const url = await create()
  if (dir) {
    const dial = () =>
      new WebSocket("wss://127.0.0.1:18782/v1/postgres", {
        headers: { "x-mockingbird-fleet": new URL(url).password },
        handshakeTimeout: 5000,
      })
    const sessions = Array.from({ length: 6 }, dial)
    await Promise.all(sessions.map((socket) => once(socket, "open")))
    await assert.rejects(once(dial(), "open"), /429/)
    const closed = Promise.all(sessions.map((socket) => once(socket, "close")))
    sessions[0].send(Buffer.alloc(256 * 1024 + 1))
    for (const socket of sessions.slice(1)) socket.close()
    await Promise.race([
      closed,
      sleep(5000, null, { ref: false }).then(() => assert.fail("Session limit")),
    ])
  }
  const a = connect(url)
  const b = connect(await create())
  const key = randomUUID()
  const large = key.repeat(2048)
  assert.equal((await a.query("select $1::text as value", [large])).rows[0].value, large)
  await a.query("create table notes (id serial primary key, body text not null)")
  await a.query("insert into notes (body) values ($1)", [key])
  const client = await a.connect()
  try {
    if (dir) {
      const query = { name: "idle_resume", text: "select $1::text as value", values: [key] }
      await client.query("set application_name = 'sleep_test'")
      await client.query(query)
      await sleep(12500) // Allow workerd to hibernate an eligible socket.
      assert.equal((await client.query(query)).rows[0].value, key)
      assert.equal((await client.query("show application_name")).rows[0].application_name, "sleep_test")
    }
    await client.query("begin")
    if (dir) await sleep(12500) // Cross the first shared wall-time reservation.
    await client.query("insert into notes (body) values ('discard')")
    await client.query("rollback")
  } finally {
    client.release()
  }
  const get = "select body from notes order by id"
  const results = await Promise.all([a.query(get), a.query(get)])
  assert(results.every((r) => r.rows.length === 1 && r.rows[0].body === key))
  await assert.rejects(b.query(get), { code: "42P01" })
  await close(a)
  await close(b)
  if (dir) {
    writeFileSync(`${dir}/restart`, "")
    for (let i = 0; i < 150 && !existsSync(`${dir}/ready`); i++) await sleep(100)
    assert(existsSync(`${dir}/ready`))
  }
  const next = connect(url)
  assert.equal((await next.query(get)).rows[0].body, key)
  const inserted = await next.query("insert into notes (body) values ($1) returning id", [key])
  assert(inserted.rows[0].id > 1)
  await admin(fleets[0], "/reset")
  await close(next)
  await assert.rejects(connect(url).query(get), { code: "42P01" })
  const wrong = new URL(url)
  wrong.password = "a".repeat(64)
  await assert.rejects(connect(wrong.href).query("select 1"))
  const plain = new URL(url)
  plain.searchParams.set("sslmode", "disable")
  await assert.rejects(connect(plain.href).query("select 1"))
}
try {
  try {
    await run()
  } finally {
    await Promise.allSettled([...pools].map(close))
    local?.close()
    await Promise.all(fleets.map((f) => admin(f, "")))
  }
  console.log(
    "Postgres TLS, pooling, commits, rollback, reconnect, isolation, reset and cleanup passed.",
  )
} catch (error) {
  console.error("Postgres smoke failed", error.code ?? error.name)
  if (dir)
    console.error(
      error.stack
        ?.split("\n")
        .filter((line) => line.includes("smoke.mjs:"))
        .join("\n"),
    )
  process.exitCode = 1
}
