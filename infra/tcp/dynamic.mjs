// This client only targets the isolated workerd instance in local.sh.
import assert from "node:assert/strict"
import { createHash, randomBytes } from "node:crypto"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { connect } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { connect as tls } from "node:tls"
import pg from "pg"
import { startRelay } from "./local-relay.mjs"

const dir = process.env.LOCAL_GATEWAY_DIR
assert(dir)
const host = "127.0.0.1"
const port = 18782
const auth = `Bearer ${readFileSync(`${dir}/control`, "utf8").trim()}`
const send = (path, options = {}) =>
  fetch(`https://${host}:${port}${path}`, {
    redirect: "error",
    signal: AbortSignal.timeout(5000),
    ...options,
  })
const relay = await startRelay(port)
const identity = () =>
  createHash("sha256")
    .update(readFileSync(`/proc/${relay.pid}/exe`))
    .digest("hex")
const original = identity()
async function config(mode) {
  const r = await send(`/fixture/${mode}`, { method: "POST", headers: { authorization: auth } })
  assert.equal(r.status, 200)
  return (await r.json()).polls
}
async function refresh(mode) {
  const baseline = await config(mode)
  for (let i = 0; i < 60; i++) {
    await sleep(100)
    if ((await config("polls")) > baseline + 1) return
  }
  throw Error("Relay did not refresh listeners")
}
async function create() {
  const r = await send("/v1/fleets", { method: "POST" })
  assert.equal(r.status, 201)
  const url = new URL((await r.json()).databaseUrl)
  assert.equal(url.searchParams.get("sslmode"), "verify-full")
  url.hostname = host
  url.port = String(relay.port)
  return url
}
async function line(socket) {
  let data = ""
  while (!data.endsWith("\n")) {
    const chunk = await new Promise((resolve, reject) => {
      const close = () => {
        clean()
        reject(Error("closed"))
      }
      const receive = (bytes) => {
        clean()
        resolve(bytes)
      }
      const clean = () => {
        socket.off("close", close)
        socket.off("data", receive)
        socket.off("error", close)
      }
      socket.once("close", close).once("error", close).once("data", receive)
    })
    data += chunk.toString()
    assert(data.length <= 128)
  }
  return data.trimEnd()
}
async function probe(password, direct = false) {
  const raw = connect({ host, port: await relay.listener(direct ? "direct" : "probe") })
  if (!direct) assert.equal(await line(raw), "START")
  const s = tls({ socket: raw, host, rejectUnauthorized: true })
  await once(s, "secureConnect")
  assert(s.authorized)
  assert.equal(await line(s), "TOKEN")
  s.write(password)
  try {
    const [id, pg] = (await line(s)).split(" ")
    assert.match(id, /^[a-f0-9]{64}$/)
    return { id, pg, s }
  } catch (e) {
    s.destroy()
    throw e
  }
}
async function pressure(percent) {
  const response = await send("/v1/allowance", {
    method: "POST",
    headers: { authorization: auth, "x-allowance": String(percent) },
    body: JSON.stringify({
      updated: Date.now(),
      goal: 30000,
      base: 2500,
      ceiling: 2500,
      fixed: 900,
      lag: 0,
      product: 0,
      metered: percent === 0 ? 1600 : 0,
    }),
  })
  assert.equal(response.status, 204)
}
const url = await create()
const other = await create()
const db = new pg.Client({
  connectionString: url.href,
  connectionTimeoutMillis: 5000,
  query_timeout: 5000,
})
try {
  await db.connect()
  assert(db.connection.stream.authorized)
  const pid = db.processID
  const check = async () => {
    assert.equal(identity(), original)
    assert.equal((await db.query("select pg_backend_pid() as id")).rows[0].id, pid)
  }
  await check()
  assert.equal((await send("/fixture/add", { method: "POST" })).status, 403)
  await refresh("add")
  await check()
  const a = await probe(url.password)
  const b = await probe(other.password, true)
  assert.equal(a.pg, "1")
  assert.equal(b.pg, "0")
  assert(a.id !== b.id)
  b.s.destroy()
  await assert.rejects(probe(randomBytes(32).toString("hex")), /closed/)
  await refresh("invalid")
  const again = await probe(url.password)
  assert(again.id === a.id)
  again.s.destroy()
  await check()
  await refresh("conflict")
  const secure = await probe(other.password, true)
  assert(secure.id === b.id)
  secure.s.destroy()
  await pressure(0)
  assert.equal((await send("/v1/fleets", { method: "POST" })).status, 429)
  await assert.rejects(probe(other.password), /closed/)
  await pressure(100)
  const recovered = await probe(other.password)
  assert(recovered.id === b.id)
  recovered.s.destroy()
  await refresh("restore")
  const removed = connect({ host, port: await relay.listener("probe") })
  await assert.rejects(once(removed, "connect"), { code: "ECONNREFUSED" })
  a.s.write('{"route":"foreign"}\n')
  assert.equal(await line(a.s), '{"route":"foreign"}')
  a.s.destroy()
  await check()
  console.log(
    "Live listener add, invalid config, rollback, verified TLS, Fleet routing and budget recovery passed",
  )
} finally {
  await db.end().catch(() => {})
  relay.close()
}
