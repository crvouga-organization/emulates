// Public Postgres ingress. Terminate TLS here, keep all database state in the Worker.

import { once } from "node:events"
import { readFileSync } from "node:fs"
import { createRequire } from "node:module"
import net from "node:net"
import tls from "node:tls"
import { fileURLToPath } from "node:url"

const { WebSocket, createWebSocketStream } = createRequire(import.meta.url)("ws")

async function read(socket, size) {
  for (;;) {
    const data = socket.read(size)
    if (data) return data
    if (socket.destroyed || socket.readableEnded) throw Error("closed")
    await once(socket, "readable", { signal: AbortSignal.timeout(10000) })
  }
}

async function packet(socket, limit) {
  const length = await read(socket, 4)
  const n = length.readUInt32BE()
  if (n < 5 || n > limit) throw Error("invalid packet")
  return Buffer.concat([length, await read(socket, n - 4)])
}

function reject(socket) {
  if (socket.destroyed) return
  const reason = Buffer.from("SFATAL\0C08006\0MDatabase connection unavailable\0\0")
  const header = Buffer.alloc(5)
  header[0] = 69
  header.writeUInt32BE(reason.length + 4, 1)
  socket.end(Buffer.concat([header, reason]))
}

export function gateway(cert, upstream) {
  const clients = new Map()
  const context = tls.createSecureContext({ ...cert, minVersion: "TLSv1.2" })
  const server = net.createServer((raw) => {
    const source = raw.remoteAddress
    const count = clients.get(source) ?? 0
    if (count >= 16) return raw.destroy()
    clients.set(source, count + 1)
    raw.setNoDelay(true)
    let socket = raw
    let ws
    const deadline = setTimeout(() => raw.destroy(), 12000)
    const lifetime = setTimeout(() => raw.destroy(), 15 * 60_000)
    raw.on("error", () => raw.destroy())
    raw.once("close", () => {
      clearTimeout(deadline)
      clearTimeout(lifetime)
      ws?.terminate()
      const n = clients.get(source) - 1
      if (n) clients.set(source, n)
      else clients.delete(source)
    })
    async function open() {
      const request = await read(raw, 8)
      if (request.readUInt32BE() !== 8 || request.readUInt32BE(4) !== 80877103) return raw.destroy()
      raw.write("S")
      socket = new tls.TLSSocket(raw, { isServer: true, secureContext: context })
      socket.on("error", () => raw.destroy())
      const startup = await packet(socket, 8192)
      if (startup.readUInt32BE(4) !== 196608 || startup.at(-1) !== 0) throw Error("startup")
      // AuthenticationCleartextPassword is sent only inside the encrypted connection.
      socket.write(Buffer.from([82, 0, 0, 0, 8, 0, 0, 0, 3]))
      if ((await read(socket, 1))[0] !== 112) throw Error("authentication")
      const password = await packet(socket, 80)
      const id = password.subarray(4, -1).toString("utf8")
      if (password.at(-1) !== 0 || !/^[a-f0-9]{64}$/.test(id)) throw Error("authentication")
      if (raw.destroyed) return
      ws = new WebSocket(upstream, {
        headers: { "x-mockingbird-fleet": id },
        handshakeTimeout: 6000,
        perMessageDeflate: false,
        maxPayload: 1048576,
        followRedirects: false,
      })
      await once(ws, "open")
      clearTimeout(deadline)
      socket.setTimeout(60_000, () => raw.destroy())
      const wire = createWebSocketStream(ws)
      wire.on("error", () => raw.destroy())
      wire.on("close", () => socket.end())
      wire.write(startup)
      socket.pipe(wire).pipe(socket)
    }
    open().catch(() => {
      if (socket === raw) raw.destroy()
      else reject(socket)
    })
  })
  server.maxConnections = 128
  return server
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const base = `${process.env.CREDENTIALS_DIRECTORY}/`
  const server = gateway(
    { cert: readFileSync(`${base}fullchain.pem`), key: readFileSync(`${base}privkey.pem`) },
    "wss://fleet.mockingbird.codes/v1/postgres",
  )
  server.listen(5432, "0.0.0.0")
}
