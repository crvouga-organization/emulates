import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { once } from "node:events"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { setTimeout as sleep } from "node:timers/promises"
import pg from "pg"
import { gateway } from "./gateway.mjs"

const dir = process.env.LOCAL_GATEWAY_DIR
const origin = dir ? "https://127.0.0.1:18782" : "https://fleet.mockingbird.codes"
const api = `${origin}/v1/fleets`
const local = dir
  ? gateway(
      { cert: readFileSync(`${dir}/fullchain.pem`), key: readFileSync(`${dir}/privkey.pem`) },
      "wss://127.0.0.1:18782/v1/postgres",
    )
  : null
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
  const url = new URL(fleet.databaseUrl)
  assert.equal(url.hostname, "db.mockingbird.codes")
  assert.equal(url.searchParams.get("sslmode"), "verify-full")
  if (local) {
    url.hostname = "127.0.0.1"
    url.port = String(local.address().port)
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
    local.listen(0, "127.0.0.1")
    await once(local, "listening")
    const probe = spawn(
      "openssl",
      [
        "s_client",
        "-starttls",
        "postgres",
        "-connect",
        `127.0.0.1:${local.address().port}`,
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
  const a = connect(url)
  const b = connect(await create())
  const key = randomUUID()
  await a.query("create table notes (id serial primary key, body text not null)")
  await a.query("insert into notes (body) values ($1)", [key])
  const client = await a.connect()
  try {
    await client.query("begin")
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
