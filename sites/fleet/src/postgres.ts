import type { DurableObjectState } from "@cloudflare/workers-types"
import { webSocketConnection } from "@crvouga/mockingbird-fleet/in-process"
import { bytes, documents, MAX_STATE, readState } from "./state.js"

function fields(value: unknown, names: string[]) {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).length === names.length &&
    names.every((name) => Object.hasOwn(value, name))
  )
}
const key = "default/postgres"
const digest = async (data: Uint8Array<ArrayBuffer>) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("")
const encode = (data: Uint8Array) => {
  let result = ""
  for (let i = 0; i < data.length; i += 12288)
    result += btoa(String.fromCharCode(...data.subarray(i, i + 12288)))
  return result
}
type Socket = Parameters<typeof webSocketConnection>[0] & { accept(): void }
declare const WebSocketPair: new () => { 0: unknown; 1: Socket }

// The native wire server waits for durable.write before acknowledging a commit.
// Use the fleet's native Postgres envelope, chunk table, integrity index and budget.
export async function openPostgres(ctx: DurableObjectState) {
  const { createWireServer } = await import("@crvouga/mockingbird-service-postgres/transport")
  const { storage } = ctx
  const blobs = documents(storage)
  let closed = false
  const index = () =>
    readState(storage.sql.exec<{ usage: string }>("SELECT usage FROM fleet").one().usage)
  const server = await createWireServer({
    databaseName: "postgres",
    durable: {
      async read() {
        const state = index()
        const raw = blobs.read(key)
        if (!raw && state.sizes[key] === undefined) return null
        if (
          !raw ||
          raw.length !== state.sizes[key] ||
          (await digest(new Uint8Array(raw))) !== state.hashes[key]
        )
          throw Error("Invalid Postgres image")
        const doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))
        const snapshot = doc.namespaces.default
        if (
          !fields(doc, ["format", "version", "namespaces", "settings", "snapshots"]) ||
          typeof doc.version !== "string" ||
          !fields(doc.namespaces, ["default"]) ||
          !fields(snapshot, ["format", "clock", "faults", "databases"]) ||
          !fields(snapshot.clock, ["frozen", "wallOffsetMs"]) ||
          snapshot.clock.frozen !== false ||
          snapshot.clock.wallOffsetMs !== 0 ||
          !fields(snapshot.faults, []) ||
          doc.format !== "mockingbird.service-state/v1" ||
          snapshot.format !== "mockingbird.postgres/v1" ||
          !Array.isArray(snapshot.databases) ||
          !Array.isArray(doc.settings) ||
          doc.settings.length ||
          !fields(doc.snapshots, [])
        )
          throw Error("Unsupported Postgres image")
        const result = new Map<string, Uint8Array>()
        for (const db of snapshot.databases) {
          if (
            !fields(db, ["name", "bytes"]) ||
            typeof db.name !== "string" ||
            typeof db.bytes !== "string" ||
            result.has(db.name)
          )
            throw Error("Invalid database")
          result.set(
            db.name,
            Uint8Array.from(atob(db.bytes), (c) => c.charCodeAt(0)),
          )
        }
        return result
      },
      async write(image: ReadonlyMap<string, Uint8Array>) {
        const data = new TextEncoder().encode(
          JSON.stringify({
            format: "mockingbird.service-state/v1",
            version: "0.0.0-development",
            settings: [],
            snapshots: {},
            namespaces: {
              default: {
                format: "mockingbird.postgres/v1",
                databases: [...image].map(([name, value]) => ({ name, bytes: encode(value) })),
                clock: { frozen: false, wallOffsetMs: 0 },
                faults: {},
              },
            },
          }),
        )
        if (data.length > MAX_STATE)
          throw Object.assign(Error("Fleet storage full"), { code: "ENOSPC" })
        const hash = await digest(data)
        if (closed) throw Error("Fleet reset")
        storage.transactionSync(() => {
          const state = index()
          if (bytes(state) - (state.sizes[key] ?? 0) + data.length > MAX_STATE)
            throw Object.assign(Error("Fleet storage full"), { code: "ENOSPC" })
          if (state.hashes[key] === hash) return
          blobs.write(key, data)
          state.sizes[key] = data.length
          state.hashes[key] = hash
          state.writes++
          storage.sql.exec("UPDATE fleet SET usedAt=?, usage=?", Date.now(), JSON.stringify(state))
        })
      },
    },
  })
  const sockets = new Set<Socket>()
  return {
    close() {
      closed = true
      for (const socket of sockets) socket.close(1001, "reset")
      ctx.waitUntil(server.close().catch(() => {}))
    },
    connect() {
      if (closed || sockets.size >= 6) return new Response(null, { status: 429 })
      const { 0: client, 1: socket } = new WebSocketPair()
      socket.accept()
      sockets.add(socket)
      const end = () => socket.close(1001, "session ended")
      const lifetime = setTimeout(end, 15 * 60_000)
      let idle = setTimeout(end, 60_000)
      let remaining = 1024 * 1024
      let frames = 600
      const wire = webSocketConnection(socket)
      const readable = wire.readable.pipeThrough(
        new TransformStream<Uint8Array, Uint8Array>({
          transform(chunk, controller) {
            remaining -= chunk.length
            if (closed || chunk.length > 256 * 1024 || remaining < 0 || --frames < 0)
              throw Error("Session limit")
            clearTimeout(idle)
            idle = setTimeout(end, 60_000)
            controller.enqueue(chunk)
          },
        }),
      )
      let output = 4 * 1024 * 1024
      const writer = wire.writable.getWriter()
      const writable = new WritableStream<Uint8Array>({
        async write(chunk) {
          output -= chunk.length
          if (closed || output < 0) {
            end()
            throw Error("Session limit")
          }
          await writer.write(chunk)
        },
        close: () => writer.close(),
        abort: () => writer.abort(),
      })
      void server
        .accept({ readable, writable })
        .catch(end)
        .finally(() => {
          clearTimeout(idle)
          clearTimeout(lifetime)
          sockets.delete(socket)
        })
      return new Response(null, { status: 101, webSocket: client } as ResponseInit)
    },
  }
}
