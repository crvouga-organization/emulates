// Client and WSS echo endpoint run outside the relay process. Never dial production.
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { once } from "node:events"
import { readFileSync } from "node:fs"
import { createServer } from "node:https"
import { connect } from "node:net"
import { setTimeout as sleep } from "node:timers/promises"
import { createSecureContext, connect as tls } from "node:tls"
import { WebSocketServer } from "ws"
import { startRelay } from "./local-relay.mjs"

const dir = process.env.LOCAL_GATEWAY_DIR
const cert = readFileSync(`${dir}/fullchain.pem`)
const key = readFileSync(`${dir}/privkey.pem`)
const secureContext = createSecureContext({ ca: cert })
const host = "127.0.0.1"
const token = "b".repeat(64)
const server = createServer({ cert, key })
const upstream = new WebSocketServer({ server })
let refresh = 0
let listeners = [{ service: "postgres", port: 5432 }]
upstream.on("connection", (socket, request) => {
  socket.on("error", () => {})
  const send = (cmd) => socket.send(JSON.stringify(cmd))
  if (request.url === "/v1/tcp/listeners") {
    refresh++
    return send({ listeners })
  }
  if (request.url === "/v1/tcp/postgres") {
    send({ read: 8 })
    socket.once("message", () => {
      socket.send(Buffer.from("S"))
      send("tls")
      send({ read: 9 })
      socket.once("message", (startup) => {
        socket.send(Buffer.from("520000000800000003", "hex"))
        send({ read: 70 })
        socket.once("message", (auth) => {
          assert.equal(auth.subarray(5, -1).toString(), token)
          send({ route: token })
          socket.send(startup)
        })
      })
    })
    return
  }
  if (request.url === "/v1/tcp/banner") {
    socket.send(Buffer.from("start"))
    send({ read: 3 })
    socket.once("message", (bytes) => {
      assert.equal(bytes.toString(), "tls")
      send("tls")
      send({ route: token })
      socket.send(Buffer.from("ready"))
    })
    return
  }
  if (request.url === "/v1/tcp/echo") {
    send("tls")
    socket.send(Buffer.from("hello"))
    send({ read: 2 })
    socket.once("message", (bytes) => {
      assert.equal(bytes.toString(), "ok")
      send({ route: token })
      socket.send(Buffer.from("ready"))
    })
    return
  }
  assert(["/v1/postgres", "/v1/echo", "/v1/banner"].includes(request.url))
  assert.equal(request.headers["x-mockingbird-fleet"], token)
  socket.on("message", (data) => socket.send(data))
})
server.listen(0, host)
await once(server, "listening")
const relay = await startRelay(server.address().port)
if (process.env.RELAY_CPU)
  execFileSync("taskset", ["-pc", process.env.RELAY_CPU, String(relay.pid)])
const ticks = Number(execFileSync("getconf", ["CLK_TCK"]))
const group = process.env.RELAY_CGROUP
function sample(phase) {
  const proc = (path) => readFileSync(`/proc/${relay.pid}/${path}`, "utf8")
  const fields = proc("stat").split(" ")
  const status = proc("status")
  const metric = (key) => Number(new RegExp(`${key}:\\s+(\\d+)`).exec(status)[1])
  const read = (file) => Number(readFileSync(`${group}/${file}`, "utf8")) / 1024
  console.log(
    phase,
    JSON.stringify({
      rssKiB: metric("VmRSS"),
      peakRssKiB: metric("VmHWM"),
      cpuSeconds: (Number(fields[13]) + Number(fields[14])) / ticks,
      elapsedMs: Math.round(performance.now()),
      ...(group ? { groupKiB: read("memory.current"), peakGroupKiB: read("memory.peak") } : {}),
    }),
  )
}
async function reload(next) {
  const before = refresh
  listeners = next
  for (let i = 0; i < 50 && before === refresh; i++) await sleep(50)
  assert(refresh > before)
  await sleep(50)
}
async function checkListeners(existing) {
  const original = listeners
  // Invalid configuration must preserve the original listener.
  await reload([{ service: "bad", port: 80 }])
  await roundTrip(existing)
  await reload([...original, { service: "echo", port: 6379 }, { service: "banner", port: 6380 }])
  const direct = tls({ host, port: await relay.listener("echo"), secureContext })
  assert.equal((await once(direct, "data"))[0].toString(), "hello")
  direct.write("ok")
  assert.equal((await once(direct, "data"))[0].toString(), "ready")
  const plain = connect({ host, port: await relay.listener("banner") })
  assert.equal((await once(plain, "data"))[0].toString(), "start")
  plain.write("tls")
  const upgraded = tls({ socket: plain, host, secureContext })
  assert.equal((await once(upgraded, "data"))[0].toString(), "ready")
  await reload(original)
  for (const stream of [direct, upgraded]) {
    const control = JSON.stringify({ route: "foreign" })
    stream.write(control)
    assert.equal((await once(stream, "data"))[0].toString(), control)
    stream.destroy()
  }
  await roundTrip(existing)
}
const sockets = []
const total = Number(process.env.RELAY_SESSIONS ?? 2048)
const timer = setTimeout(() => {
  throw Error("Relay test timed out")
}, 180000)

function dial(i) {
  const group = Math.floor(i / 16)
  return connect({
    host,
    port: relay.port,
    localAddress: `127.0.${Math.floor(group / 250)}.${(group % 250) + 2}`,
  })
}

async function open(i) {
  const tcp = dial(i)
  tcp.write(Buffer.from("0000000804d2162f", "hex"))
  assert.equal((await once(tcp, "data"))[0].toString(), "S")
  const socket = tls({ socket: tcp, secureContext, host })
  const startup = Buffer.from("000000090003000000", "hex")
  socket.write(startup)
  assert.equal((await once(socket, "data"))[0].toString("hex"), "520000000800000003")
  socket.write(
    Buffer.concat([Buffer.from("7000000045", "hex"), Buffer.from(token), Buffer.alloc(1)]),
  )
  assert.deepEqual((await once(socket, "data"))[0], startup)
  socket.pause()
  sockets.push(socket)
}
async function rejected(i) {
  const connection = dial(i)
  connection.on("error", () => {})
  await new Promise((resolve) => connection.once("close", resolve))
}
const payload = Buffer.alloc(4096, 42)
async function roundTrip(socket) {
  socket.write(payload)
  // TCP may split one echo across several reads.
  let received = 0
  while (received < payload.length) {
    const chunk = socket.read()
    if (!chunk) {
      await once(socket, "readable")
      continue
    }
    assert.deepEqual(chunk, payload.subarray(received, received + chunk.length))
    received += chunk.length
  }
}
try {
  assert(Number.isInteger(total) && total >= 16 && total <= 10000)
  for (let i = 0; i < total; i += 64) {
    await Promise.all(Array.from({ length: Math.min(64, total - i) }, (_, j) => open(i + j)))
    if (i === 0) {
      await rejected(0)
      await checkListeners(sockets[0])
    }
  }
  if (total === 10000) await rejected(total)
  sample("connected")
  await sleep(1000)
  sample("idle")
  if (group && total === 10000)
    assert(Number(readFileSync(`${group}/memory.current`, "utf8")) < total * 25 * 1024)
  const start = performance.now()
  const rounds = Number(process.env.RELAY_ROUNDS ?? 8)
  for (let i = 0; i < rounds; i++) await Promise.all(sockets.map(roundTrip))
  const elapsed = Math.round(performance.now() - start)
  sample("sustained")
  const status = readFileSync(`/proc/${relay.pid}/status`, "utf8")
  const peak = Number(/^VmHWM:\s+(\d+)/m.exec(status)[1])
  console.log(
    `${total} TLS sessions, ${rounds * total} local 4 KiB round trips in ${elapsed} ms, Rust relay peak RSS ${peak} KiB`,
  )
  const reconnects = Math.min(512, total)
  for (const socket of sockets.splice(0, reconnects)) socket.destroy()
  await sleep(200)
  await Promise.all(Array.from({ length: reconnects }, (_, i) => open(i)))
  await Promise.all(sockets.map(roundTrip))
  sample(`reconnected ${reconnects}`)
  if (group) assert(Number(readFileSync(`${group}/memory.peak`, "utf8")) < 320 * 1024 * 1024)
  assert(peak < 270 * 1024, "Relay exceeded the service memory high watermark")
} finally {
  clearTimeout(timer)
  for (const socket of sockets) socket.destroy()
  relay.close()
  for (const socket of upstream.clients) socket.terminate()
  upstream.close()
  server.close()
}
