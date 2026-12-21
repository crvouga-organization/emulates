import type { DurableObjectState } from "@cloudflare/workers-types"
import { readDurableJournal } from "@crvouga/emulates-core"
import type { Archive } from "./archive.js"
import { ALLOCATION_ROWS, JOURNAL_ROWS, rowsFor } from "./meter.js"
import { bytes, CHUNK_BYTES, documents, MAX_STATE, readState } from "./state.js"
import { shardFor } from "./tcp-budget.js"

const key = "default/postgres"
// Frames extend the tail chunk while it stays this small, so one commit rewrites
// one bounded chunk row plus the fleet row instead of inserting a row per frame.
const TAIL_MAX_BYTES = 16_384
const DAY = 86_400_000

const digest = async (data: Uint8Array<ArrayBuffer>) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("")
const exactBuffer = (data: Uint8Array): ArrayBuffer =>
  data.buffer instanceof ArrayBuffer &&
  data.byteOffset === 0 &&
  data.byteLength === data.buffer.byteLength
    ? data.buffer
    : data.slice().buffer

// Each append authenticates its predecessor. Checkpoint and ordered frames
// concatenate to the same journal understood by the engine on recovery.
async function extend(previous: string, frame: Uint8Array) {
  const bytes = new Uint8Array(64 + frame.length)
  bytes.set(new TextEncoder().encode(previous))
  bytes.set(frame, 64)
  return digest(bytes)
}
async function checksum(raw: Uint8Array) {
  const records = readDurableJournal(raw)
  const data =
    raw.buffer instanceof ArrayBuffer ? (raw as Uint8Array<ArrayBuffer>) : new Uint8Array(raw)
  if (!records || records.length === 1) return digest(data)
  const endOf = (record: Uint8Array) => record.byteOffset - raw.byteOffset + record.length
  const checkpoint = records[0]
  if (!checkpoint) throw Error("Missing journal checkpoint")
  let offset = endOf(checkpoint)
  let hash = await digest(data.subarray(0, offset))
  for (const record of records.slice(1)) {
    const next = endOf(record)
    hash = await extend(hash, raw.subarray(offset, next))
    offset = next
  }
  return hash
}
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
// Reserve hosting capacity for a commit before writing it. Throws with ENOSPC
// (53100 disk_full to the client) when the daily or storage ceiling is reached.
export type Charge = (totalBytes: number, rows: number) => Promise<void>
export async function openPostgres(
  ctx: DurableObjectState,
  archive?: Archive,
  charge?: Charge,
  onWrite?: () => void,
  onFatal?: () => void,
) {
  const [{ createWireServer }, { Database }] = await Promise.all([
    import("@crvouga/emulates-service-postgres/transport"),
    import("@crvouga/emulates-service-postgres"),
  ])
  const { storage } = ctx
  const blobs = documents(storage)
  let closed = false
  let archivedAtOpen = false
  let part = 0,
    tail = 0,
    previous = ""

  const hasFleet = () => {
    if (!archive?.enabled) return true
    const result = storage.sql.exec(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='fleet'",
    )
    const rows = Array.isArray(result) ? result : result.toArray()
    return rows.length > 0
  }
  const nextPart = () => {
    const exists = storage.sql.exec(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='emulates_fleet'",
    )
    const hasTable = (Array.isArray(exists) ? exists : exists.toArray()).length > 0
    if (!hasTable) return 0
    const row = storage.sql
      .exec<{ next: number }>(
        "SELECT coalesce(max(part) + 1, 0) AS next FROM emulates_fleet WHERE name=?",
        key,
      )
      .toArray()[0]
    return Number(row?.next ?? 0)
  }
  const index = () =>
    readState(storage.sql.exec<{ usage: string }>("SELECT usage FROM fleet").one().usage)
  // A commit is acknowledged only after append resolves, so the frame must already be in
  // SQLite by then. The Durable Object output gate then holds the acknowledgement until
  // the write is confirmed durable. Never buffer an acknowledged frame in memory: an
  // eviction, deploy or crash would silently drop a commit the client saw succeed.
  const fatalClose = () => {
    closed = true
    onFatal?.()
    ctx.waitUntil(server.close().catch(() => {}))
  }
  const runAtomic = <T>(work: () => Promise<T>): Promise<T> => {
    const promise =
      typeof ctx.blockConcurrencyWhile === "function" ? ctx.blockConcurrencyWhile(work) : work()
    ctx.waitUntil(promise.catch(() => {}))
    return promise
  }
  const appendFrame = (frame: Uint8Array, nextHash: string) => {
    const combine = tail > 0 && tail + frame.length <= TAIL_MAX_BYTES
    try {
      storage.transactionSync(() => {
        const state = index()
        if (state.hashes[key] !== previous) throw Error("Stale checkpoint")
        if (bytes(state) + frame.length > MAX_STATE)
          throw Object.assign(Error("Fleet storage full"), { code: "ENOSPC" })
        const data = exactBuffer(frame)
        if (combine) {
          const result = storage.sql.exec(
            "UPDATE emulates_fleet SET bytes=CAST(bytes||? AS BLOB) WHERE name=? AND part=? AND length(bytes)=? RETURNING part",
            data,
            key,
            part - 1,
            tail,
          )
          if (!result.toArray().length) throw Error("Missing journal tail")
        } else {
          storage.sql.exec(
            "INSERT INTO emulates_fleet (name, part, bytes) VALUES (?, ?, ?)",
            key,
            part,
            data,
          )
        }
        if (!state.namespaces.includes("default")) state.namespaces.push("default")
        state.sizes[key] = (state.sizes[key] ?? 0) + frame.length
        state.hashes[key] = nextHash
        state.writes++
        storage.sql.exec(
          "UPDATE fleet SET usedAt=max(usedAt,?), usage=?",
          Date.now(),
          JSON.stringify(state),
        )
      })
    } catch (error) {
      // A refused write rolls back in SQLite, and the engine undoes the commit in memory
      // and reports it as not persisted. Only a broken journal chain needs every session
      // to reopen from the last durable image.
      const message = error instanceof Error ? error.message : ""
      if (message === "Stale checkpoint" || message === "Missing journal tail") fatalClose()
      throw error
    }
    previous = nextHash
    tail = combine ? tail + frame.length : frame.length
    if (!combine) part++
    onWrite?.()
  }

  const server = await createWireServer({
    database: new Database({ now: "system", random: "os" }),
    databaseName: "postgres",
    allowDatabaseSelection: true,
    // Logical replication (Zero and other pgoutput subscribers) holds slots in memory: keep a
    // fleet's share small, well under its 5 MB of state. A lost slot means a fresh copy.
    replication: { maxSlots: 2, maxRetainedBytes: 4 * 1024 * 1024 },
    durable: {
      async read() {
        if (!hasFleet()) {
          const deep = await archive?.loadDeep()
          if (!deep) throw Error("Missing fleet")
          if (deep.usage.retentionDays !== 0) deep.usage.retentionDays = 0
          archivedAtOpen = true
          if (deep.usage.sizes[key] === undefined) {
            const { template } = await import("./template.js")
            return new Map([["postgres", await template(deep.usage.template ?? "empty")]])
          }
          const raw = deep.parts.get(key)
          if (
            !raw ||
            raw.length !== deep.usage.sizes[key] ||
            (deep.usage.hashes[key] !== null && (await checksum(raw)) !== deep.usage.hashes[key])
          )
            throw Error("Invalid Postgres image")
          return decodeImage(raw)
        }
        const state = index()
        const archived =
          state.cold || state.r2Op || state.r2EraseOp ? await archive?.thaw(state) : undefined
        archivedAtOpen = !!archived
        // A pending marker keeps every partition local; only a real cold copy needs R2.
        if (state.cold && state.cold !== "pending" && !archived) throw Error("Archive unavailable")
        if (state.sizes[key] === undefined) {
          const { template } = await import("./template.js")
          return new Map([["postgres", await template(state.template ?? "empty")]])
        }
        const raw = archived ? archived.get(key) : blobs.read(key)
        if (
          !raw ||
          raw.length !== state.sizes[key] ||
          (state.hashes[key] !== null && (await checksum(raw)) !== state.hashes[key])
        )
          throw Error("Invalid Postgres image")
        return decodeImage(raw)
      },
      async write(image: ReadonlyMap<string, Uint8Array>) {
        return runAtomic(async () => {
          const single = image.size === 1 ? image.get("postgres") : undefined
          const data =
            single ??
            new TextEncoder().encode(
              JSON.stringify({
                format: "emulates.service-state/v1",
                version: "0.0.0-development",
                settings: [],
                snapshots: {},
                namespaces: {
                  default: {
                    format: "emulates.postgres/v1",
                    databases: [...image].map(([name, value]) => ({ name, bytes: encode(value) })),
                    clock: { frozen: false, wallOffsetMs: 0 },
                    faults: {},
                  },
                },
              }),
            )
          if (data.length > MAX_STATE)
            throw Object.assign(Error("Fleet storage full"), { code: "ENOSPC" })
          const hash = await digest(data as Uint8Array<ArrayBuffer>)
          if (closed) throw Error("Fleet reset")
          const fleetExists = hasFleet()
          const deep = fleetExists
            ? undefined
            : (archive?.deepState() ?? (await archive?.loadDeep()))
          if (deep && deep.usage.retentionDays !== 0) deep.usage.retentionDays = 0
          const before = fleetExists ? index() : deep?.usage
          if (!before) throw Error("Fleet reset")
          await charge?.(
            bytes(before) - (before.sizes[key] ?? 0) + data.length,
            rowsFor(data.length) + (fleetExists ? 0 : ALLOCATION_ROWS),
          )
          if (closed) throw Error("Fleet reset")
          const nextTotal = bytes(before) - (before.sizes[key] ?? 0) + data.length
          const minArchive = archive?.min ?? Infinity
          // The alarm re-arms itself from usedAt; each setAlarm is a billed write.
          if (
            !fleetExists ||
            archivedAtOpen ||
            (bytes(before) < minArchive && nextTotal >= minArchive)
          ) {
            const now = Date.now()
            const nextAlarm = archive
              ? archive.nextAlarm(now, before, nextTotal)
              : now + (before.retentionDays || 7) * DAY
            await storage.setAlarm(nextAlarm)
          }
          if (closed) throw Error("Fleet reset")
          if (fleetExists && before.cold && before.cold !== "pending") {
            if (!archive) throw Error("Archive unavailable")
            await archive.thaw(before)
            if (closed) throw Error("Fleet reset")
          }
          let wrote = false
          let matched = false
          storage.transactionSync(() => {
            // An HTTP write may have restored the fleet row from the archive while this
            // commit awaited its charge. Then write on top of that row instead.
            if (!fleetExists && deep && archive && !hasFleet()) {
              const state = structuredClone(deep.usage)
              if (bytes(state) - (state.sizes[key] ?? 0) + data.length > MAX_STATE)
                throw Object.assign(Error("Fleet storage full"), { code: "ENOSPC" })
              storage.sql.exec("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
              archive.promote(state, key, deep)
              blobs.write(key, data)
              if (!state.namespaces.includes("default")) state.namespaces.push("default")
              state.sizes[key] = data.length
              state.hashes[key] = hash
              state.writes++
              state.r2Bytes = deep.compressedBytes
              state.archiveVersion = 2
              state.shard ??= shardFor(ctx.id.toString())
              storage.sql.exec(
                "INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)",
                exactBuffer(deep.admin),
                Date.now(),
                JSON.stringify(state),
              )
              wrote = true
              return
            }
            const state = index()
            if (bytes(state) - (state.sizes[key] ?? 0) + data.length > MAX_STATE)
              throw Object.assign(Error("Fleet storage full"), { code: "ENOSPC" })
            if (state.hashes[key] === hash && !state.cold) {
              matched = true
              return
            }
            if (state.cold) {
              if (!archive) throw Error("Archive unavailable")
              archive.promote(state, key)
            }
            blobs.write(key, data)
            if (!state.namespaces.includes("default")) state.namespaces.push("default")
            state.sizes[key] = data.length
            state.hashes[key] = hash
            state.writes++
            storage.sql.exec(
              "UPDATE fleet SET usedAt=max(usedAt,?), usage=?",
              Date.now(),
              JSON.stringify(state),
            )
            wrote = true
          })
          if (wrote) {
            onWrite?.()
            previous = hash
            archivedAtOpen = false
            tail = 0
            part = Math.ceil(data.length / CHUNK_BYTES)
          } else if (matched) {
            previous = hash
            archivedAtOpen = false
            tail = 0
            part = nextPart()
          }
        })
      },
      async append(name: string, frame: Uint8Array) {
        return runAtomic(async () => {
          if (closed) throw Error("Fleet reset")
          if (name !== "postgres" || !part) return false
          if (!previous) throw Error("Missing checkpoint")
          if (!hasFleet()) {
            fatalClose()
            throw Error("Fleet reset")
          }
          const initialState = index()
          if (initialState.cold && initialState.cold !== "pending") return false
          // Too large to append: the engine falls back to a full checkpoint write,
          // which reports disk_full when the fleet really is out of space.
          if (bytes(initialState) + frame.length > MAX_STATE) return false
          const hash = await extend(previous, frame)
          if (closed) throw Error("Fleet reset")
          await charge?.(bytes(initialState) + frame.length, JOURNAL_ROWS)
          if (closed) throw Error("Fleet reset")
          if (!hasFleet()) {
            fatalClose()
            throw Error("Fleet reset")
          }
          const liveState = index()
          if (liveState.cold && liveState.cold !== "pending") return false
          if (liveState.hashes[key] !== previous) {
            fatalClose()
            throw Error("Stale checkpoint")
          }
          const prevBytes = bytes(liveState)
          if (prevBytes + frame.length > MAX_STATE) return false
          const minArchive = archive?.min ?? Infinity
          if (prevBytes < minArchive && prevBytes + frame.length >= minArchive) {
            const now = Date.now()
            const nextAlarm = archive
              ? archive.nextAlarm(now, liveState, prevBytes + frame.length)
              : now + (liveState.retentionDays || 7) * DAY
            await storage.setAlarm(nextAlarm)
          }
          appendFrame(frame, hash)
          return true
        })
      },
    },
  })
  return {
    connect(peer: import("./tcp.js").Peer) {
      // Batch adjacent protocol messages into one TLS write. Never queue more
      // than one frame, delay a checkpoint or leave a partial response on close.
      let pendingOut: Uint8Array | undefined
      let used = 0
      let queued = false
      const flush = () => {
        if (!pendingOut) return
        const bytes = pendingOut.subarray(0, used)
        pendingOut = undefined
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
          if (!pendingOut) {
            // Most toy queries fit in 256 bytes. Keep the same frame limit
            // for large replies without allocating it for every small one.
            pendingOut = new Uint8Array(bytes.length <= 256 ? 256 : 2048)
            if (!queued) {
              queued = true
              queueMicrotask(() => {
                queued = false
                flush()
              })
            }
          }
          if (used + bytes.length > pendingOut.length) {
            const larger = new Uint8Array(2048)
            larger.set(pendingOut.subarray(0, used))
            pendingOut = larger
          }
          pendingOut.set(bytes, used)
          used += bytes.length
        },
        end,
        destroy() {
          peer.end()
        },
      }
      void server
        .accept(stream, {
          ...peer,
          idle(checkpoint) {
            flush()
            peer.idle(checkpoint)
          },
        })
        .then(end, () => peer.end())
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

export function decodeImage(raw: Uint8Array) {
  // Legacy JSON and multi-database images retain their existing reader.
  if (raw[0] !== 123) return new Map([["postgres", raw]])
  const doc = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw))
  const snapshot = doc?.namespaces?.default
  const prefix =
    typeof doc?.format === "string" && /^([a-z]+)\.service-state\/v1$/.exec(doc.format)?.[1]
  if (prefix && snapshot?.format === `${prefix}.postgres/v1`) {
    doc.format = "emulates.service-state/v1"
    snapshot.format = "emulates.postgres/v1"
  }
  const isObj = (v: unknown): v is Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v)
  const docKeys = new Set(["format", "version", "namespaces", "settings", "snapshots"])
  const snapKeys = new Set(["format", "databases", "clock", "faults"])
  const clockKeys = new Set(["now", "frozen", "wallOffsetMs"])
  const dbKeys = new Set(["name", "bytes"])
  // One character class only: a repeated group overflows V8's regex stack near 4.8 MB, which
  // would leave a fleet close to its storage limit unable to reopen.
  const strictBase64 = (s: string) => s.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(s)
  if (
    !isObj(doc) ||
    Object.keys(doc).some((k) => !docKeys.has(k)) ||
    doc.format !== "emulates.service-state/v1" ||
    (doc.version !== undefined && typeof doc.version !== "string") ||
    !isObj(doc.namespaces) ||
    Object.keys(doc.namespaces).length !== 1 ||
    !isObj(snapshot) ||
    Object.keys(snapshot).some((k) => !snapKeys.has(k)) ||
    snapshot.format !== "emulates.postgres/v1" ||
    !isObj(snapshot.clock) ||
    Object.keys(snapshot.clock).some((k) => !clockKeys.has(k)) ||
    typeof snapshot.clock.frozen !== "boolean" ||
    (snapshot.clock.now !== undefined && !Number.isFinite(snapshot.clock.now)) ||
    (snapshot.clock.wallOffsetMs !== undefined && !Number.isFinite(snapshot.clock.wallOffsetMs)) ||
    !isObj(snapshot.faults) ||
    Object.keys(snapshot.faults).length > 0 ||
    !Array.isArray(snapshot.databases) ||
    snapshot.databases.length === 0 ||
    !Array.isArray(doc.settings) ||
    doc.settings.length > 0 ||
    !isObj(doc.snapshots) ||
    Object.keys(doc.snapshots).length > 0
  )
    throw Error("Unsupported Postgres image")
  const result = new Map<string, Uint8Array>()
  for (const db of snapshot.databases) {
    if (
      !isObj(db) ||
      Object.keys(db).some((k) => !dbKeys.has(k)) ||
      typeof db.name !== "string" ||
      db.name.length === 0 ||
      typeof db.bytes !== "string" ||
      !strictBase64(db.bytes) ||
      result.has(db.name)
    )
      throw Error("Invalid database")
    const native = Uint8Array as typeof Uint8Array & { fromBase64?(s: string): Uint8Array }
    result.set(
      db.name,
      native.fromBase64?.(db.bytes) ?? Uint8Array.from(atob(db.bytes), (c) => c.charCodeAt(0)),
    )
  }
  return result
}
