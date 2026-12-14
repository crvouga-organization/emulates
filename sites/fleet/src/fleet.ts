import type { DurableObjectState, WebSocket as Socket } from "@cloudflare/workers-types"
import { createDurableFleet } from "@crvouga/mockingbird-fleet/cloudflare"
import { readBounded } from "./body.js"
import { services } from "./services.js"
import {
  bytes,
  documents,
  type FleetState,
  initialState,
  MAX_STATE,
  namespacePattern,
  partition,
  readState,
} from "./state.js"
import { TcpSessions, tcpServices } from "./tcp.js"
import type { Objects } from "./tcp-budget.js"

export { services }

const DAY = 86_400_000
const LIFETIME = 2 * DAY
const MAX_RESPONSE = 1_048_576
const MAX_WARM = 4
const problem = (status: number, error: string) => Response.json({ error }, { status })
const ok = () => Response.json({ ok: true })
const missing = () => problem(404, "Fleet expired or not found")
function offline(): never {
  throw new Error("Outbound requests disabled")
}
const digest = async (token: string) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))

// Consume the emulator stream before committing its changes. A slow reader outside the
// object must never hold admission, a timer, or an in-progress snapshot open.
async function buffered(response: Response) {
  if (!response.body) return response
  const data = await readBounded(response.body, MAX_RESPONSE, 3000)
  if (data === "timeout") return problem(504, "Emulator response timed out")
  if (data === "oversize") return undefined
  return new Response(data, response)
}

// A single SQLite-backed object owns all services and namespaces. Each (namespace, service)
// has its own blob, so a write never serializes another partition and RESET is a cold delete.
// The inner runtime always sees 'default'. Only vendor credentials reach it.
function open(ctx: DurableObjectState, key: string, name: string, state: FleetState) {
  const snapshot = partition(ctx.storage, key, name, state.sizes[key], state.hashes[key])
  const host = createDurableFleet(ctx, {
    idleMs: 0,
    answerMs: 3000,
    maxConnections: 0,
    fetch: Object.assign(async () => offline(), { preconnect: offline }),
    services: { [name]: services[name as keyof typeof services] },
    persistence: snapshot.persistence,
  })
  return {
    name,
    failed: snapshot.failed,
    dispose: () => host.fleet.dispose({ save: false }),
    async run(request: Request) {
      const instance = await host.fleet.run(name, (runtime) => runtime)
      const sqlite = instance.sqlite as { totalChanges?: number }
      const before = sqlite.totalChanges
      const response = await buffered(await host.fetch(request))
      // The public host never serves request logs.
      instance.journal.clear()
      if (!response || response.status >= 500) return { response, change: undefined }
      // GET may still mutate records (e.g. Stripe's billing clock). Skip capture only on
      // reads where the engine positively reports no change, including after hydration.
      if (request.method !== "GET" || before === undefined || before !== sqlite.totalChanges)
        await host.fleet.flush()
      return { response, change: snapshot.take() }
    },
  }
}

export class Fleet {
  private readonly tcp: TcpSessions
  private readonly warm = new Map<string, ReturnType<typeof open>>()
  constructor(
    private readonly ctx: DurableObjectState,
    env: { BUDGET: Objects },
  ) {
    this.tcp = new TcpSessions(ctx, env.BUDGET)
  }

  webSocketMessage(socket: Socket, data: ArrayBuffer | string) {
    return this.ctx.blockConcurrencyWhile(async () => {
      try {
        await this.tcp.message(socket, data)
      } catch {
        this.tcp.disconnect(socket)
      }
    })
  }
  webSocketClose(socket: Socket) {
    this.tcp.disconnect(socket)
  }
  webSocketError(socket: Socket) {
    this.tcp.disconnect(socket)
  }

  private read() {
    const { sql } = this.ctx.storage
    // A guessed or expired ID must never create a table or alarm.
    if (!sql.exec("SELECT 1 FROM sqlite_master WHERE name='fleet'").toArray().length) return
    return sql
      .exec<{ admin: ArrayBuffer; usedAt: number; usage: string }>(
        "SELECT admin, usedAt, usage FROM fleet",
      )
      .one()
  }

  private retire(entry: ReturnType<typeof open>) {
    // Never flush rejected changes or let a stuck response block a reset.
    this.ctx.waitUntil(entry.dispose().catch(() => {}))
  }

  private async clear() {
    this.tcp.close()
    for (const entry of this.warm.values()) this.retire(entry)
    this.warm.clear()
    await this.ctx.storage.deleteAlarm()
    await this.ctx.storage.deleteAll()
  }

  // Move the alarm only when it fires. The exact last use already travels with quota writes.
  alarm() {
    return this.ctx.blockConcurrencyWhile(async () => {
      const row = this.read()
      if (!row) return
      if (row.usedAt + LIFETIME <= Date.now()) await this.clear()
      else await this.ctx.storage.setAlarm(row.usedAt + LIFETIME)
    })
  }

  fetch(request: Request) {
    // Keep the lock through asynchronous imports, stream consumption and digesting. On any
    // unhandled storage error the object restarts, discarding the uncommitted warm cache.
    return this.ctx.blockConcurrencyWhile(() => this.handle(request))
  }

  private async handle(request: Request) {
    const { storage } = this.ctx
    const { sql } = storage
    const now = Date.now()
    const { pathname } = new URL(request.url)
    const name = request.headers.get("x-mockingbird-service")
    const namespace = request.headers.get("x-mockingbird-namespace") ?? "default"
    if (!namespacePattern.test(namespace)) return problem(400, "Invalid namespace")
    const row = this.read()
    if (name === null && pathname === "/healthz") return new Response(null, { status: 204 })
    if (name === null && pathname === "/__admin/create" && request.method === "POST") {
      if (row) return problem(409, "Fleet already exists")
      const { adminToken } = (await request.json()) as { adminToken: string }
      const admin = await digest(adminToken)
      const usage = initialState()
      await storage.setAlarm(now + LIFETIME)
      sql.exec("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
      sql.exec("INSERT INTO fleet VALUES (?, ?, ?)", admin.buffer, now, JSON.stringify(usage))
      return ok()
    }
    if (!row) return missing()
    if (row.usedAt + LIFETIME <= now) {
      await this.clear()
      return missing()
    }
    if (name === null) {
      const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1]
      if (!token) return problem(401, "Admin token required")
      const expected = new Uint8Array(row.admin)
      const actual = await digest(token)
      if (actual.reduce((diff, n, i) => diff | (n ^ (expected[i] ?? 0)), 0) !== 0)
        return problem(401, "Invalid admin token")
      if (pathname === "/__admin/delete" && request.method === "DELETE") {
        await this.clear()
        return ok()
      }
    }
    let usage: FleetState
    try {
      usage = readState(row.usage)
    } catch {
      // The authenticated DELETE above remains available for recovery.
      return problem(503, "Fleet state unavailable")
    }
    const save = () => sql.exec("UPDATE fleet SET usedAt=?, usage=?", now, JSON.stringify(usage))
    const blobs = documents(storage)
    if (name === null) {
      if (pathname === "/__admin/status" && request.method === "GET")
        return Response.json({
          loaded: [
            ...new Set(
              [...this.warm.values()]
                .map((entry) => entry.name)
                .concat([...this.tcp.servers.keys()]),
            ),
          ].sort(),
          writes: usage.writes,
          bytes: bytes(usage),
          namespaces: usage.namespaces.length,
          callsToday: usage.day === Math.floor(now / DAY) ? usage.daily : 0,
        })
      if (pathname !== "/__admin/reset" || request.method !== "POST")
        return problem(404, "Unknown control")
      const prefix = `${namespace}/`
      if (namespace === "default") this.tcp.close()
      for (const [key, entry] of this.warm)
        if (key.startsWith(prefix)) {
          this.retire(entry)
          this.warm.delete(key)
        }
      storage.transactionSync(() => {
        for (const key of Object.keys(usage.sizes)) {
          if (!key.startsWith(prefix)) continue
          blobs.delete(key)
          delete usage.sizes[key]
          delete usage.hashes[key]
        }
        usage.namespaces = usage.namespaces.filter((n) => n !== namespace)
        save()
      })
      return ok()
    }
    const tcp =
      pathname === `/v1/${name}` &&
      request.method === "GET" &&
      request.headers.get("upgrade") === "websocket" &&
      namespace === "default" &&
      tcpServices.get(name)
    if (
      !tcp &&
      (!Object.hasOwn(services, name) ||
        pathname.startsWith("/_") ||
        request.headers.has("upgrade"))
    )
      return problem(404, "Unknown service path")
    if (
      name === "stripe" &&
      (!/^\/v1\/[a-z0-9_]+(?:\/|$)/.test(pathname) || pathname.startsWith("/v1/webhook_endpoints"))
    )
      return problem(403, "Only Stripe API calls without webhook registration are supported")
    const day = Math.floor(now / DAY)
    const minute = Math.floor(now / 60_000)
    if (day !== usage.day) Object.assign(usage, { day, daily: 0 })
    if (minute !== usage.minute) Object.assign(usage, { minute, calls: 0 })
    if (usage.daily >= 2000 || usage.calls >= 120) {
      const until = usage.daily >= 2000 ? (day + 1) * DAY : (minute + 1) * 60_000
      const response = problem(429, "Fleet request limit reached")
      response.headers.set("retry-after", String(Math.ceil((until - now) / 1000)))
      return response
    }
    if (!usage.namespaces.includes(namespace)) {
      if (usage.namespaces.length >= 20) return problem(429, "Namespace limit reached")
      usage.namespaces.push(namespace)
    }
    usage.daily++
    usage.calls++
    if (tcp) {
      save()
      try {
        const shard = request.headers.get("x-mockingbird-shard")
        if (!shard || !/^tcp-[a-f0-9]$/.test(shard)) return problem(403, "Missing TCP admission")
        return this.tcp.connect(name, shard)
      } catch {
        return problem(503, "TCP service unavailable")
      }
    }
    const headers = new Headers(request.headers)
    for (const header of [...headers.keys()])
      if (header.startsWith("x-mockingbird-")) headers.delete(header)
    headers.set("x-mockingbird-service", name)
    const key = `${namespace}/${name}`
    let entry = this.warm.get(key)
    this.warm.delete(key)
    if (!entry) {
      if (this.warm.size >= MAX_WARM) {
        const oldest = this.warm.keys().next().value as string
        const retired = this.warm.get(oldest)
        if (retired) this.retire(retired)
        this.warm.delete(oldest)
      }
      entry = open(this.ctx, key, name, usage)
    }
    // Only a committed runtime can re-enter the cache. On failure the next
    // request reopens this partition from SQLite, never its speculative state.
    try {
      let result: Awaited<ReturnType<typeof entry.run>>
      try {
        result = await entry.run(new Request(request, { headers }))
      } catch {
        save()
        return entry.failed()
          ? problem(503, "Stored state unavailable. Reset this namespace to discard it.")
          : problem(502, "Emulator request failed")
      }
      const { change, response } = result
      if (!response || response.status >= 500) {
        save()
        return problem(
          response?.status ?? 502,
          response ? "Emulator request failed" : "Response exceeds 1 MiB",
        )
      }
      if (change) {
        if (bytes(usage) - (usage.sizes[key] ?? 0) + change.data.length > MAX_STATE) {
          save()
          return problem(507, "Fleet exceeds 5 MB. Reset a namespace to free space.")
        }
        usage.sizes[key] = change.data.length
        usage.hashes[key] = change.hash
        usage.writes++
      }
      try {
        storage.transactionSync(() => {
          if (change) blobs.write(key, change.data)
          save()
        })
      } catch {
        return problem(503, "Fleet storage unavailable")
      }
      this.warm.set(key, entry)
      return response
    } finally {
      if (!this.warm.has(key)) this.retire(entry)
    }
  }
}
