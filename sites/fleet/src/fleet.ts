import type { DurableObjectState, WebSocket as Socket } from "@cloudflare/workers-types"
import { createDurableFleet } from "@crvouga/mockingbird-fleet/cloudflare"
import { Archive, type ArchiveEnv, COLD_AFTER } from "./archive.js"
import { readBounded } from "./body.js"
import { ALLOCATION_ROWS, LEASE_RETRY, lease, rowsFor, Writes } from "./meter.js"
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
import { admitTcp, type Objects } from "./tcp-budget.js"

export { services }

const DAY = 86_400_000
const MAX_RESPONSE = 1_048_576
const MAX_WARM = 4
const problem = (status: number, error: string) => Response.json({ error }, { status })
const ok = () => Response.json({ ok: true })
const missing = () => problem(404, "Fleet expired or not found")
const shardPattern = /^tcp-[a-f0-9]$/
const sourcePattern = /^[a-f0-9]{16}$/
const retryAt = (ms: number, response: Response) => {
  response.headers.set("retry-after", String(Math.max(1, Math.ceil((ms - Date.now()) / 1000))))
  return response
}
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
function open(
  ctx: DurableObjectState,
  key: string,
  name: string,
  state: FleetState,
  archived?: Uint8Array,
) {
  const snapshot = partition(ctx.storage, key, name, state.sizes[key], state.hashes[key], archived)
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
  private readonly archive: Archive
  private readonly tcp: TcpSessions
  private readonly warm = new Map<string, ReturnType<typeof open>>()
  private readonly budget: Objects
  private readonly writes: Writes
  private leaseRefused = 0
  constructor(
    private readonly ctx: DurableObjectState,
    env: { BUDGET: Objects } & ArchiveEnv,
  ) {
    this.budget = env.BUDGET
    this.writes = new Writes(env.BUDGET)
    this.archive = new Archive(ctx.storage, env, `fleet/v1/${ctx.id.toString()}`)
    this.tcp = new TcpSessions(ctx, env.BUDGET, this.archive, (total, rows) =>
      this.chargeCommit(total, rows),
    )
  }

  // Every write is paid for before it happens: rows from the shard's daily pool and
  // stored bytes from its leased ceiling. Returns a refusal, or undefined when paid.
  private async cost(
    usage: FleetState,
    shard: string | undefined,
    source: string | undefined,
    total: number,
    rows: number,
  ) {
    if (!shard || !shardPattern.test(shard)) return problem(503, "Hosting budget unavailable")
    const leased = await lease(
      this.budget,
      shard,
      source,
      usage.lease,
      total,
      Date.now() + (usage.retentionDays ?? 7) * DAY + 900_000,
      Date.now() < this.leaseRefused,
    )
    if (leased === "limit") this.leaseRefused = Date.now() + LEASE_RETRY
    if (leased === "limit")
      return retryAt(
        Date.now() + 3_600_000,
        problem(507, "Hosted storage is full. Reset a namespace or retry later."),
      )
    if (leased === "unavailable") return problem(503, "Hosting budget unavailable")
    if (leased) usage.lease = leased
    const taken = await this.writes.take(rows, shard, source)
    if (taken === "limit")
      return retryAt(
        (Math.floor(Date.now() / DAY) + 1) * DAY,
        problem(429, "Daily hosted write capacity reached"),
      )
    if (taken === "unavailable") return problem(503, "Hosting budget unavailable")
    return undefined
  }

  // Leases are bookkeeping: keep them current on use, never refuse a read over them.
  private async renew(usage: FleetState, shard: string | null, source: string | undefined) {
    if (!shard || !shardPattern.test(shard)) return false
    const leased = await lease(
      this.budget,
      shard,
      source,
      usage.lease,
      bytes(usage),
      Date.now() + (usage.retentionDays ?? 7) * DAY + 900_000,
    )
    if (typeof leased !== "object") return false
    usage.lease = leased
    return true
  }

  private async chargeCommit(total: number, rows: number) {
    const row = this.read()
    if (!row) throw Error("Fleet reset")
    const usage = readState(row.usage)
    const before = JSON.stringify(usage.lease)
    const refused = await this.cost(usage, this.tcp.shard, this.tcp.source, total, rows)
    if (refused)
      throw Object.assign(
        Error(refused.status === 503 ? "hosting budget unavailable" : "hosting limit reached"),
        {
          code: refused.status === 503 ? "EIO" : "ENOSPC",
        },
      )
    if (JSON.stringify(usage.lease) !== before)
      this.ctx.storage.sql.exec("UPDATE fleet SET usage=?", JSON.stringify(usage))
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

  private async clear(until = 0) {
    this.tcp.close()
    for (const entry of this.warm.values()) this.retire(entry)
    this.warm.clear()
    const storage = this.ctx.storage
    const row = this.read()
    // Unknown metadata must not block owner deletion. Retire locally before
    // removing a cold copy, so a failed remote delete can only be retried.
    const pending = !!row && /"(cold|backing)"\s*:/.test(row.usage)
    if (until > Date.now() || pending) {
      await storage.setAlarm(pending ? Date.now() + 3600000 : until)
      storage.transactionSync(() => {
        storage.sql.exec("DROP TABLE IF EXISTS mockingbird_fleet")
        storage.sql.exec("DROP TABLE IF EXISTS fleet")
        storage.sql.exec("CREATE TABLE retired(until INTEGER, pending INTEGER)")
        storage.sql.exec("INSERT INTO retired VALUES(?,?)", until, Number(pending))
      })
      if (pending) {
        await storage.sync()
        await this.finishDeletion({ until, pending: 1 })
      }
    } else {
      await storage.deleteAll()
      await storage.deleteAlarm()
    }
  }
  private async finishDeletion(row: { until: number; pending: number }) {
    const storage = this.ctx.storage
    if (row.pending) {
      await storage.setAlarm(Date.now() + 3600000)
      await this.archive.erase()
      storage.sql.exec("UPDATE retired SET pending=0")
    }
    if (row.until > Date.now()) await storage.setAlarm(row.until)
    else await this.clear()
  }
  private retired() {
    const { sql } = this.ctx.storage
    return sql.exec("SELECT 1 FROM sqlite_master WHERE name='retired'").toArray().length
      ? sql.exec<{ until: number; pending: number }>("SELECT until,pending FROM retired").one()
      : undefined
  }
  private async schedule(used: number, days: number) {
    await this.ctx.storage.setAlarm(
      used + (Number.isFinite(this.archive.min) ? COLD_AFTER : days * DAY),
    )
  }
  alarm() {
    return this.ctx.blockConcurrencyWhile(async () => {
      const row = this.read()
      if (!row) {
        const retired = this.retired()
        if (retired) await this.finishDeletion(retired)
        return
      }
      const usage = readState(row.usage)
      const expiry = row.usedAt + (usage.retentionDays ?? 7) * DAY
      const cold = row.usedAt + COLD_AFTER
      if (expiry <= Date.now()) {
        await this.ctx.storage.setAlarm(Date.now() + 3600000)
        return this.clear()
      }
      if (Number.isFinite(this.archive.min) && !usage.cold && cold > Date.now())
        return this.ctx.storage.setAlarm(cold)
      await this.ctx.storage.setAlarm(expiry)
      if (expiry - Date.now() < 86400000 && usage.cold !== "pending") return
      if (!this.ctx.getWebSockets().some((socket) => socket.readyState === 1)) {
        try {
          if (!usage.cold && bytes(usage) >= this.archive.min) this.tcp.close()
          const next = await this.archive.freeze(usage)
          if (next && next < expiry - DAY) await this.ctx.storage.setAlarm(next)
        } catch {
          // Keep the hot copy on provider failure. Bound retries during outages.
          await this.ctx.storage.setAlarm(Math.min(expiry, Date.now() + DAY))
        }
      }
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
    let row = this.read()
    if (name === null && pathname === "/healthz") return new Response(null, { status: 204 })
    if (name === null && pathname === "/__admin/create" && request.method === "POST") {
      if (row) return problem(409, "Fleet already exists")
      const { adminToken } = (await request.json()) as { adminToken: string }
      const admin = await digest(adminToken)
      const usage = initialState()
      await this.schedule(now, 7)
      sql.exec("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
      sql.exec("INSERT INTO fleet VALUES (?, ?, ?)", admin.buffer, now, JSON.stringify(usage))
      return ok()
    }
    const until = Number(request.headers.get("x-mockingbird-activate"))
    const owner = request.headers.get("x-mockingbird-owner")
    if (!row && owner && until > now && !this.retired()) {
      if (name === null) {
        if (request.headers.get("authorization") !== `Bearer ${owner}`)
          return problem(401, "Invalid admin token")
        if (pathname === "/__admin/delete") {
          await this.clear(until)
          return ok()
        }
        if (pathname === "/__admin/reset") return ok()
        return Response.json({ loaded: [], writes: 0, bytes: 0, namespaces: 0, callsToday: 0 })
      }
      if (Number(request.headers.get("x-mockingbird-tier") ?? 100) <= 10)
        return problem(429, "New fleets paused")
      const usage = initialState()
      usage.template = request.headers.get("x-mockingbird-template") ?? "empty"
      const retention = request.headers.get("x-mockingbird-retention")
      usage.retentionDays = retention === "45" ? 45 : retention === "3" ? 3 : 7
      if (usage.retentionDays === 45 && !(await this.archive.permit("activate")).ok)
        return problem(429, "Daily extended fleet activation limit reached")
      // A new fleet must hold its lease and pay for its rows before it exists.
      const offered = request.headers.get("x-mockingbird-source") ?? undefined
      const refused = await this.cost(
        usage,
        request.headers.get("x-mockingbird-shard") ?? undefined,
        offered && sourcePattern.test(offered) ? offered : undefined,
        0,
        ALLOCATION_ROWS,
      )
      if (refused) return refused
      const admin = await digest(owner)
      await this.schedule(now, usage.retentionDays)
      storage.transactionSync(() => {
        sql.exec("CREATE TABLE fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
        sql.exec("INSERT INTO fleet VALUES (?, ?, ?)", admin.buffer, now, JSON.stringify(usage))
      })
      row = this.read()
    }
    if (!row) return missing()
    if (name === null) {
      const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1]
      if (!token) return problem(401, "Admin token required")
      const expected = new Uint8Array(row.admin)
      const actual = await digest(token)
      if (actual.reduce((diff, n, i) => diff | (n ^ (expected[i] ?? 0)), 0) !== 0)
        return problem(401, "Invalid admin token")
      if (pathname === "/__admin/delete" && request.method === "DELETE") {
        // Give the stored bytes back now. A failure only waits for the lease to end.
        try {
          const held = readState(row.usage).lease
          const shard = request.headers.get("x-mockingbird-shard")
          if (held && shard && shardPattern.test(shard))
            await lease(this.budget, shard, undefined, held, "release", Date.now())
        } catch {
          /* bookkeeping only */
        }
        await this.clear(until)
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
    if (row.usedAt + (usage.retentionDays ?? 7) * DAY <= now) {
      await this.clear()
      return missing()
    }
    const save = () =>
      sql.exec(
        "UPDATE fleet SET usedAt=max(usedAt,?), usage=?",
        request.headers.has("upgrade") ? now + 900000 : now,
        JSON.stringify(usage),
      )
    const blobs = documents(storage)
    const shard = request.headers.get("x-mockingbird-shard")
    const offered = request.headers.get("x-mockingbird-source") ?? undefined
    const source = offered && sourcePattern.test(offered) ? offered : undefined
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
      try {
        await this.archive.forReset(usage)
      } catch {
        return problem(503, "Archive temporarily unavailable")
      }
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
      if (await this.renew(usage, shard, source)) save()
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
      // Internal: lets the gateway cache this denial. Emulated vendor 429s lack it.
      response.headers.set("x-mockingbird-limit", "fleet")
      return response
    }
    if (!usage.namespaces.includes(namespace)) {
      if (usage.namespaces.length >= 20) return problem(429, "Namespace limit reached")
      usage.namespaces.push(namespace)
    }
    usage.daily++
    usage.calls++
    await this.renew(usage, shard, source)
    if (tcp) {
      save()
      try {
        const shard = request.headers.get("x-mockingbird-shard")
        if (!shard || !/^tcp-[a-f0-9]$/.test(shard)) return problem(403, "Missing TCP admission")
        if (offered !== undefined && !source) return problem(403, "Invalid TCP source")
        let tier = Number(request.headers.get("x-mockingbird-tier") ?? 100)
        // Unsigned keys cannot be checked at the edge. Admit them only now that the
        // fleet is known to exist, so guessed keys never spend the shared pool.
        if (request.headers.get("x-mockingbird-admitted") !== "1") {
          const decision = await admitTcp(this.budget, shard, source)
          if (!decision.ok) return decision
          tier = Number(decision.headers.get("x-tier") ?? 0)
        }
        return this.tcp.connect(name, shard, tier, source)
      } catch {
        return problem(503, "TCP service unavailable")
      }
    }
    // Refuse unsupported or over-quota calls before fetching private data.
    let archived: Map<string, Uint8Array> | undefined
    if (usage.cold) {
      try {
        archived = await this.archive.thaw(usage)
      } catch {
        return problem(503, "Archive temporarily unavailable")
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
      entry = open(this.ctx, key, name, usage, archived?.get(key))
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
        const total = bytes(usage) - (usage.sizes[key] ?? 0) + change.data.length
        if (total > MAX_STATE) {
          save()
          return problem(507, "Fleet exceeds 5 MB. Reset a namespace to free space.")
        }
        const refused = await this.cost(
          usage,
          shard ?? undefined,
          source,
          total,
          rowsFor(change.data.length),
        )
        if (refused) {
          save()
          return refused
        }
        if (usage.cold) await this.schedule(now, usage.retentionDays ?? 7)
        usage.sizes[key] = change.data.length
        usage.hashes[key] = change.hash
        usage.writes++
      }
      try {
        storage.transactionSync(() => {
          if (change) {
            this.archive.promote(usage, key)
            blobs.write(key, change.data)
          }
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
