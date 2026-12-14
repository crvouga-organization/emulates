import type { DurableObjectState } from "@cloudflare/workers-types"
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
  const native = data as Uint8Array & { toBase64?(): string }
  if (native.toBase64) return native.toBase64()
  let result = ""
  for (let i = 0; i < data.length; i += 12288)
    result += btoa(String.fromCharCode(...data.subarray(i, i + 12288)))
  return result
}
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
          const native = Uint8Array as typeof Uint8Array & { fromBase64?(s: string): Uint8Array }
          result.set(
            db.name,
            native.fromBase64?.(db.bytes) ??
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
  return {
    connect(peer: import("./tcp.js").Peer) {
      // Batch adjacent protocol messages into one TLS write. Never queue more
      // than one frame, delay a checkpoint or leave a partial response on close.
      let pending: Uint8Array | undefined
      let used = 0
      let queued = false
      const flush = () => {
        if (!pending) return
        const bytes = pending.subarray(0, used)
        pending = undefined
        used = 0
        peer.write(bytes)
      }
      const end = () => {
        flush()
        peer.end()
      }
      let input: (data: Uint8Array) => void
      const close: (() => void)[] = []
      const stream = {
        on(event: string, listener: (...args: never[]) => void) {
          if (event === "data") input = listener as (data: Uint8Array) => void
          if (event === "close") close.push(listener as () => void)
        },
        write(bytes: Uint8Array) {
          if (used + bytes.length > 2048) flush()
          if (bytes.length >= 2048) return peer.write(bytes)
          if (!pending) {
            pending = new Uint8Array(2048)
            if (!queued) {
              queued = true
              queueMicrotask(() => {
                queued = false
                flush()
              })
            }
          }
          pending.set(bytes, used)
          used += bytes.length
        },
        end,
        destroy: peer.end,
      }
      void server
        .accept(stream, {
          ...peer,
          idle(checkpoint) {
            flush()
            peer.idle(checkpoint)
          },
        })
        .then(end, peer.end)
      return {
        input(data: Uint8Array) {
          input(data)
        },
        close() {
          for (const fn of close) fn()
        },
      }
    },
    close() {
      closed = true
      ctx.waitUntil(server.close().catch(() => {}))
    },
  }
}
