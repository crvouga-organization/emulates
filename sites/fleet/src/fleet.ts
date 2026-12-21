import type {
  DurableObjectState,
  DurableObjectStorage,
  WebSocket as Socket,
} from "@cloudflare/workers-types"
import { createDurableFleet } from "@crvouga/emulates-fleet/cloudflare"
import {
  Archive,
  type ArchiveEnv,
  archiveRetryAt,
  COLD_AFTER,
  type DeepArchive,
} from "./archive.js"
import { readBounded } from "./body.js"
import { isAdminCall } from "./browser.js"
import {
  ALLOCATION_ROWS,
  chargeShard,
  LEASE_RETRY,
  lease,
  r2Revert,
  rowsFor,
  Writes,
  wantLease,
} from "./meter.js"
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
import { admitTcp, type Objects, shardFor } from "./tcp-budget.js"

export { services }

const DAY = 86_400_000
const MAX_RESPONSE = 1_048_576
const MAX_WARM = 4
const problem = (status: number, error: string, code?: string) =>
  Response.json({ error, ...(code ? { code } : {}) }, { status })
const ok = () => Response.json({ ok: true })
const missing = () =>
  new Response(JSON.stringify({ error: "Fleet expired or not found", code: "fleet_not_found" }), {
    status: 404,
    headers: { "content-type": "application/json", "x-emulates-missing": "1" },
  })
const shardPattern = /^tcp-[a-f0-9]{1,4}$/
const sourcePattern = /^[a-f0-9]{16}$/
const opPattern = /^[a-f0-9-]{8,64}$/
const parseRetention = (raw: string | null) => {
  const parsed = raw !== null ? Number(raw) : Number.NaN
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 3650 ? parsed : 7
}
const randomOp = () =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("")
const basePathPattern = /^\/f\/[0-9a-f]{32}(?:[0-9a-f]{32})?\/[a-z0-9-]+$/
const ensureFleetTable = (sql: DurableObjectStorage["sql"]) =>
  sql.exec("CREATE TABLE IF NOT EXISTS fleet (admin BLOB, usedAt INTEGER, usage TEXT)")
const mergeLease = (
  a: { bytes: number; until: number } | undefined,
  b: { bytes: number; until: number } | undefined,
) => {
  if (!a) return b
  if (!b) return a
  return { ...a, ...b, bytes: Math.max(a.bytes, b.bytes), until: Math.max(a.until, b.until) }
}
const FLEET_LIMITS = {
  maxBytes: MAX_STATE,
  maxNamespaces: 20,
  callsPerMinute: 120,
  callsPerDay: 2000,
} as const
const retryAt = (ms: number, response: Response) => {
  response.headers.set("retry-after", String(Math.max(1, Math.ceil((ms - Date.now()) / 1000))))
  return response
}
function offline(): never {
  throw new Error("Outbound requests disabled")
}
const digest = async (token: string) =>
  new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))
const exactBuffer = (data: Uint8Array): ArrayBuffer =>
  data.buffer instanceof ArrayBuffer &&
  data.byteOffset === 0 &&
  data.byteLength === data.buffer.byteLength
    ? data.buffer
    : data.slice().buffer
function equalBytes(a: Uint8Array, b: Uint8Array) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= (a[i] ?? 0) ^ (b[i] ?? 0)
  return diff === 0
}
function equalText(a: string, b: string) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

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
      const instance = (await host.fleet.run(name, (runtime) => runtime)) as {
        sqlite?: { totalChanges?: number }
        journal: { clear(): void }
        instance?: (namespace?: string) => unknown
      }
      instance.instance?.("default")
      const before = instance.sqlite?.totalChanges
      const response = await buffered(await host.fetch(request))
      // The public host never serves request logs.
      instance.journal.clear()
      if (!response || response.status >= 500) return { response, change: undefined }
      // GET/HEAD/OPTIONS may still mutate records (e.g. Stripe's billing clock). Skip capture
      // only on reads where the engine positively reports no change, including after hydration.
      if (
        (request.method !== "GET" && request.method !== "HEAD" && request.method !== "OPTIONS") ||
        before === undefined ||
        before !== instance.sqlite?.totalChanges
      )
        await host.fleet.flush()
      return { response, change: snapshot.take() }
    },
  }
}

type MemCounts = {
  day: number
  daily: number
  minute: number
  calls: number
  usedAt: number
  unflushed: number
  savedAt: number
}

export class Fleet {
  private readonly archive: Archive
  private readonly tcp: TcpSessions
  private readonly warm = new Map<string, ReturnType<typeof open>>()
  private readonly budget: Objects
  private readonly writes: Writes
  private leaseRefused = 0
  private memCounts: MemCounts | undefined

  constructor(
    private readonly ctx: DurableObjectState,
    env: { BUDGET: Objects } & ArchiveEnv,
  ) {
    this.budget = env.BUDGET
    this.writes = new Writes(env.BUDGET)
    this.archive = new Archive(ctx.storage, env, ctx.id.toString())
    this.tcp = new TcpSessions(
      ctx,
      env.BUDGET,
      this.archive,
      (total, rows) => this.chargeCommit(total, rows),
      () => this.onPostgresWrite(),
    )
  }

  // A non-empty fleet promised permanent retention keeps it even if the archive binding
  // or the retention mode later changes: it stays hot rather than expire.
  private isPermanent(usage: FleetState) {
    return (usage.retentionDays === 0 && bytes(usage) > 0) || this.archive.isPermanent(usage)
  }

  private syncCounts(usage: FleetState, rowUsedAt: number | undefined, now: number) {
    const day = Math.floor(now / DAY)
    const minute = Math.floor(now / 60_000)
    if (day !== usage.day) Object.assign(usage, { day, daily: 0 })
    if (minute !== usage.minute) Object.assign(usage, { minute, calls: 0 })
    if (rowUsedAt === undefined) return now
    if (this.memCounts && rowUsedAt >= this.memCounts.savedAt) {
      if (this.memCounts.day === day) usage.daily = Math.max(usage.daily, this.memCounts.daily)
      if (this.memCounts.minute === minute)
        usage.calls = Math.max(usage.calls, this.memCounts.calls)
      return Math.max(rowUsedAt, this.memCounts.usedAt)
    }
    this.memCounts = undefined
    return rowUsedAt
  }

  private onPostgresWrite() {
    this.memCounts = undefined
  }

  // Every write is paid for before it happens: rows from the shard's daily pool and
  // stored bytes from its leased ceiling. Returns a refusal, or undefined when paid.
  private async cost(
    usage: FleetState,
    shard: string | undefined,
    source: string | undefined,
    total: number,
    rows: number,
    activate = false,
  ) {
    if (!shard || !shardPattern.test(shard)) return problem(503, "Hosting budget unavailable")
    const expires = Date.now() + (usage.retentionDays || 7) * DAY + 900_000
    const leasePlan = wantLease(usage.lease, total, expires)
    if (
      leasePlan &&
      Date.now() < this.leaseRefused &&
      leasePlan.want.bytes > (leasePlan.current?.bytes ?? 0)
    )
      return retryAt(
        Date.now() + 3_600_000,
        problem(507, "Hosted storage is full. Reset a namespace or retry later."),
      )
    const rowPlan =
      rows > 0
        ? this.writes.prepare(rows, source)
        : ({ status: "ok", day: Math.floor(Date.now() / DAY) } as const)
    if (rowPlan.status === "limit")
      return retryAt(
        (Math.floor(Date.now() / DAY) + 1) * DAY,
        problem(429, "Daily hosted write capacity reached"),
      )
    if (!activate && !leasePlan) {
      if (rowPlan.status === "ok") {
        if (rows > 0) this.writes.consume(rows, rowPlan.day)
        return undefined
      }
      const taken = await this.writes.take(rows, shard, source)
      if (taken === "limit")
        return retryAt(
          (Math.floor(Date.now() / DAY) + 1) * DAY,
          problem(429, "Daily hosted write capacity reached"),
        )
      if (taken === "unavailable") return problem(503, "Hosting budget unavailable")
      return undefined
    }
    const result = await chargeShard(this.budget, shard, source, {
      ...(activate ? { activate: true } : {}),
      ...(leasePlan ? { lease: leasePlan } : {}),
      ...(rowPlan.status === "need" ? { rows: rowPlan.want } : {}),
    })
    if (result.ok) {
      if (result.lease) usage.lease = result.lease
      if (rowPlan.status === "need") this.writes.credit(rowPlan.want, rows, rowPlan.day)
      else if (rows > 0) this.writes.consume(rows, rowPlan.day)
      return undefined
    }
    if (result.reason === "activate")
      return retryAt(
        (Math.floor(Date.now() / DAY) + 1) * DAY,
        problem(429, "Daily extended fleet activation limit reached", "activation_limit"),
      )
    if (result.reason === "r2-storage")
      return retryAt(
        Date.now() + 3_600_000,
        problem(
          507,
          "Permanent archive capacity reached. Pass ?ephemeral=1 for a 7-day fleet, or retry later.",
        ),
      )
    if (result.reason === "storage") {
      if (leasePlan && leasePlan.want.bytes > (leasePlan.current?.bytes ?? 0))
        this.leaseRefused = Date.now() + LEASE_RETRY
      return retryAt(
        Date.now() + 3_600_000,
        problem(507, "Hosted storage is full. Reset a namespace or retry later."),
      )
    }
    if (result.reason === "rows") {
      if (rowPlan.status === "need") this.writes.refuse(source, !!result.shareLimited, rowPlan.day)
      return retryAt(
        (Math.floor(Date.now() / DAY) + 1) * DAY,
        problem(429, "Daily hosted write capacity reached"),
      )
    }
    return problem(503, "Hosting budget unavailable")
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
      Date.now() + (usage.retentionDays || 7) * DAY + 900_000,
    )
    if (typeof leased !== "object") return false
    usage.lease = leased
    return true
  }

  private async chargeCommit(total: number, rows: number) {
    const row = this.read()
    const deep = row ? undefined : this.archive.deepState()
    const usage = row ? readState(row.usage) : deep?.usage
    if (!usage) throw Error("Fleet reset")
    const beforeLease = JSON.stringify(usage.lease)
    const beforeShard = usage.shard
    const shard = this.tcp.shard ?? usage.shard ?? shardFor(this.ctx.id.toString())
    usage.shard ??= shard
    const refused = await this.cost(usage, shard, this.tcp.source, total, rows)
    if (refused)
      throw Object.assign(
        Error(refused.status === 503 ? "hosting budget unavailable" : "hosting limit reached"),
        {
          code: refused.status === 503 ? "EIO" : "ENOSPC",
        },
      )
    if (JSON.stringify(usage.lease) === beforeLease && usage.shard === beforeShard) return
    // The Budget call above let other events run: an HTTP write, a reset or a freeze
    // may have changed the index since it was read. Merge only the bookkeeping this
    // charge owns into the current row, never write back the stale copy.
    const live = this.read()
    if (!live) {
      if (row) throw Error("Fleet reset")
      return
    }
    const current = readState(live.usage)
    const mergedLease = mergeLease(current.lease, usage.lease)
    if (mergedLease) current.lease = mergedLease
    else delete current.lease
    current.shard ??= usage.shard
    this.ctx.storage.sql.exec("UPDATE fleet SET usage=?", JSON.stringify(current))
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
    if (
      !sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='fleet'").toArray().length
    )
      return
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

  private async clear(until = 0, meta?: FleetState, remote?: { bytes: number; shard?: string }) {
    this.memCounts = undefined
    this.archive.clearDeep()
    this.tcp.close()
    for (const entry of this.warm.values()) this.retire(entry)
    this.warm.clear()
    const storage = this.ctx.storage
    const row = this.read()
    // Unknown metadata must not block owner deletion. Retire locally before
    // removing a cold copy, so a failed remote delete can only be retried.
    let pending = Boolean(remote)
    let revertOp = meta?.r2Op && opPattern.test(meta.r2Op) ? meta.r2Op : undefined
    let eraseOp = meta?.r2EraseOp && opPattern.test(meta.r2EraseOp) ? meta.r2EraseOp : undefined
    let rawR2Bytes = 0
    if (row) {
      try {
        const parsed = JSON.parse(row.usage) as unknown
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const rec = parsed as Record<string, unknown>
          if (!pending)
            pending = Boolean(
              rec.cold ||
                rec.backing ||
                (typeof rec.r2Bytes === "number" &&
                  Number.isSafeInteger(rec.r2Bytes) &&
                  rec.r2Bytes > 0) ||
                rec.r2EraseOp,
            )
          if (!revertOp && typeof rec.r2Op === "string" && opPattern.test(rec.r2Op))
            revertOp = rec.r2Op
          if (!eraseOp && typeof rec.r2EraseOp === "string" && opPattern.test(rec.r2EraseOp))
            eraseOp = rec.r2EraseOp
          if (
            typeof rec.r2Bytes === "number" &&
            Number.isSafeInteger(rec.r2Bytes) &&
            rec.r2Bytes > 0
          )
            rawR2Bytes = rec.r2Bytes
        } else if (!pending) {
          pending = true
        }
      } catch {
        if (!pending) pending = true
      }
    }
    if (revertOp) pending = true
    const r2Bytes = remote?.bytes ?? meta?.r2Bytes ?? rawR2Bytes
    if (pending && r2Bytes > 0 && !eraseOp) eraseOp = randomOp()
    const shard = remote?.shard ?? meta?.shard ?? shardFor(this.ctx.id.toString())
    if (until > Date.now() || pending || revertOp) {
      await storage.setAlarm(pending || revertOp ? Date.now() + 3600000 : until)
      storage.transactionSync(() => {
        storage.sql.exec("DROP TABLE IF EXISTS emulates_fleet")
        storage.sql.exec("DROP TABLE IF EXISTS fleet")
        storage.sql.exec("DROP TABLE IF EXISTS retired")
        storage.sql.exec(
          "CREATE TABLE retired(until INTEGER, pending INTEGER, bytes INTEGER, shard TEXT, op TEXT, revertOp TEXT)",
        )
        storage.sql.exec(
          "INSERT INTO retired (until, pending, bytes, shard, op, revertOp) VALUES (?, ?, ?, ?, ?, ?)",
          until,
          Number(pending),
          r2Bytes,
          shard,
          eraseOp ?? null,
          revertOp ?? null,
        )
      })
      if (pending || revertOp) {
        await storage.sync()
        await this.finishDeletion(
          {
            until,
            pending: Number(pending),
            hasBytes: true,
            hasOp: true,
            hasRevertOp: true,
            ...(eraseOp ? { op: eraseOp } : {}),
            ...(revertOp ? { revertOp } : {}),
          },
          r2Bytes,
          shard,
        )
      }
    } else {
      await storage.deleteAll()
      await storage.deleteAlarm()
    }
  }
  private async finishDeletion(
    row: {
      until: number
      pending: number
      hasBytes?: boolean
      hasOp?: boolean
      hasRevertOp?: boolean
      op?: string
      revertOp?: string
    },
    r2Bytes = 0,
    shard?: string,
  ) {
    const storage = this.ctx.storage
    if (row.revertOp) {
      await storage.setAlarm(Date.now() + 3600000)
      const rv = await r2Revert(
        this.budget,
        shard ?? shardFor(this.ctx.id.toString()),
        row.revertOp,
      )
      if (rv !== "ok") throw Error("R2 accounting unavailable")
      if (row.hasRevertOp) storage.sql.exec("UPDATE retired SET revertOp=NULL")
      await storage.sync()
    }
    if (row.pending) {
      await storage.setAlarm(Date.now() + 3600000)
      await this.archive.erase(r2Bytes, shard, row.op)
      if (row.hasBytes && row.hasOp)
        storage.sql.exec("UPDATE retired SET pending=0, bytes=0, op=NULL")
      else if (row.hasBytes) storage.sql.exec("UPDATE retired SET pending=0, bytes=0")
      else storage.sql.exec("UPDATE retired SET pending=0")
      await storage.sync()
    }
    if (row.until > Date.now()) await storage.setAlarm(row.until)
    else await this.clear()
  }
  private retired() {
    const { sql } = this.ctx.storage
    if (
      !sql.exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name='retired'").toArray()
        .length
    )
      return
    const row = sql
      .exec<{
        until: number
        pending: number
        bytes?: number | null
        shard?: string | null
        op?: string | null
        revertOp?: string | null
      }>("SELECT * FROM retired")
      .one()
    return {
      until: Number(row.until),
      pending: Number(row.pending),
      hasBytes: Object.hasOwn(row, "bytes"),
      hasOp: Object.hasOwn(row, "op"),
      hasRevertOp: Object.hasOwn(row, "revertOp"),
      ...(typeof row.bytes === "number" && Number.isSafeInteger(row.bytes) && row.bytes > 0
        ? { bytes: row.bytes }
        : {}),
      ...(typeof row.shard === "string" && shardPattern.test(row.shard)
        ? { shard: row.shard }
        : {}),
      ...(typeof row.op === "string" && opPattern.test(row.op) ? { op: row.op } : {}),
      ...(typeof row.revertOp === "string" && opPattern.test(row.revertOp)
        ? { revertOp: row.revertOp }
        : {}),
    }
  }
  private async schedule(now: number, usage: FleetState) {
    await this.ctx.storage.setAlarm(this.archive.nextAlarm(now, usage))
  }
  alarm() {
    return this.ctx.blockConcurrencyWhile(async () => {
      const row = this.read()
      if (!row) {
        const retired = this.retired()
        if (retired) await this.finishDeletion(retired, retired.bytes ?? 0, retired.shard)
        return
      }
      let usage: FleetState
      try {
        usage = readState(row.usage)
      } catch {
        // Keep unreadable future or corrupt state intact; owner DELETE remains available.
        return
      }
      const usedAt = this.syncCounts(usage, row.usedAt, Date.now())
      const shard = usage.shard ?? shardFor(this.ctx.id.toString())
      const permanent = this.isPermanent(usage)
      const expiry = usedAt + (usage.retentionDays || 7) * DAY
      const cold = usedAt + COLD_AFTER
      if (!permanent && expiry <= Date.now()) {
        if (usage.lease) {
          try {
            await lease(this.budget, shard, undefined, usage.lease, "release", Date.now())
          } catch {
            /* lease expires naturally */
          }
        }
        await this.ctx.storage.setAlarm(Date.now() + 3600000)
        return this.clear(0, usage)
      }
      if (Number.isFinite(this.archive.min) && !usage.cold && cold > Date.now()) {
        if (usage.r2Op || usage.r2EraseOp) await this.archive.thaw(usage)
        return this.ctx.storage.setAlarm(permanent ? cold : Math.min(expiry, cold))
      }
      if (!permanent) await this.ctx.storage.setAlarm(expiry)
      if (!permanent && expiry - Date.now() < 86400000) {
        if (usage.cold === "pending" || usage.r2Op || usage.r2EraseOp)
          await this.archive.thaw(usage)
        return
      }
      if (this.ctx.getWebSockets().some((socket) => socket.readyState === 1)) {
        if (permanent) await this.ctx.storage.setAlarm(Date.now() + COLD_AFTER)
        return
      }
      try {
        if (!usage.cold && bytes(usage) >= this.archive.min) this.tcp.close()
        const outcome = await this.archive.freeze(
          usage,
          new Uint8Array(row.admin),
          usedAt,
          permanent,
        )
        if (outcome?.deepSlept) {
          if (usage.lease) {
            try {
              await lease(this.budget, shard, undefined, usage.lease, "release", Date.now())
            } catch {
              /* lease expires naturally */
            }
          }
          for (const entry of this.warm.values()) this.retire(entry)
          this.warm.clear()
          this.memCounts = undefined
          await this.ctx.storage.deleteAll()
          await this.ctx.storage.deleteAlarm()
          return
        }
        if (outcome?.evicted && usage.lease) {
          try {
            const shrunk = await lease(this.budget, shard, undefined, usage.lease, 0, expiry)
            if (typeof shrunk === "object") {
              usage.lease = shrunk
              this.ctx.storage.sql.exec("UPDATE fleet SET usage=?", JSON.stringify(usage))
            }
          } catch {
            /* bookkeeping only */
          }
        }
        if (outcome?.retryAt && (permanent || outcome.retryAt < expiry - DAY))
          await this.ctx.storage.setAlarm(outcome.retryAt)
      } catch {
        // Keep the hot copy on provider failure. Bound retries with exponential backoff during outages.
        const retry = archiveRetryAt(usedAt, Date.now(), this.ctx.id.toString())
        await this.ctx.storage.setAlarm(permanent ? retry : Math.min(expiry, retry))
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
    const name = request.headers.get("x-emulates-service")
    const namespace = request.headers.get("x-emulates-namespace") ?? "default"
    if (!namespacePattern.test(namespace)) return problem(400, "Invalid namespace")
    let row = this.read()
    if (name === null && pathname === "/healthz") return new Response(null, { status: 204 })
    const shard = request.headers.get("x-emulates-shard")
    const offered = request.headers.get("x-emulates-source") ?? undefined
    const source = offered && sourcePattern.test(offered) ? offered : undefined
    if (name === null && pathname === "/__admin/create" && request.method === "POST") {
      if (row) return problem(409, "Fleet already exists")
      const { adminToken } = (await request.json()) as { adminToken: string }
      const usage = initialState()
      const ephemeral = new URL(request.url).searchParams.get("ephemeral") === "1"
      // Record the promise made at creation, so a later retention mode change keeps it.
      if (this.archive.permanentMode) usage.retentionDays = ephemeral ? 7 : 0
      if (shard && shardPattern.test(shard)) {
        usage.shard = shard
        const refused = await this.cost(usage, shard, source, 0, ALLOCATION_ROWS)
        if (refused) return refused
      }
      const admin = await digest(adminToken)
      await this.schedule(now, usage)
      storage.transactionSync(() => {
        ensureFleetTable(sql)
        sql.exec(
          "INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)",
          admin.buffer,
          now,
          JSON.stringify(usage),
        )
      })
      return ok()
    }
    const until = Number(request.headers.get("x-emulates-activate"))
    const owner = request.headers.get("x-emulates-owner")
    const isRetired = Boolean(this.retired())
    let deep: DeepArchive | undefined
    if (!row && !isRetired && this.archive.enabled) {
      try {
        deep = await this.archive.loadDeep()
      } catch {
        return problem(503, "Archive temporarily unavailable")
      }
    }
    // Only a permanent, non-empty fleet ever deep-sleeps. Keep that promise across later
    // retention mode changes: a deep archive is never expired on read.
    if (deep && deep.usage.retentionDays !== 0) deep.usage.retentionDays = 0
    // The public host serves a short list of emulator admin calls (the captured inbox, sign-in
    // clients and accounts, GitHub seeding), and only to the holder of the fleet's admin token.
    // The gateway sets the flag after stripping every client x-emulates-* header.
    const adminCall =
      name !== null &&
      request.headers.get("x-emulates-admin") === "1" &&
      isAdminCall(name, request.method, pathname)
    const outbox = adminCall && pathname === "/__admin/outbox"
    if (adminCall) {
      const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1]
      if (!token) return problem(401, "Admin token required")
      if (!row && !deep) {
        if (!owner || until <= now || isRetired) return missing()
        if (!equalText(token, owner)) return problem(401, "Invalid admin token")
        // A grant nobody has used yet has sent nothing. Reading it must not create it.
        if (outbox) return Response.json({ messages: [] })
      } else {
        const expected = row ? new Uint8Array(row.admin) : deep?.admin
        if (!expected?.length || !equalBytes(await digest(token), expected))
          return problem(401, "Invalid admin token")
      }
    }
    if (!row && !deep && owner && until > now && !isRetired) {
      if (name === null) {
        const bearer = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1]
        if (!bearer || !equalText(bearer, owner)) return problem(401, "Invalid admin token")
        if (pathname === "/__admin/delete") {
          // The revocation record is a table, a row and an alarm until the grant's
          // deadline. Pay for them like any allocation.
          if (!shard || !shardPattern.test(shard)) return problem(503, "Hosting budget unavailable")
          const taken = await this.writes.take(ALLOCATION_ROWS, shard, source)
          if (taken === "limit")
            return retryAt(
              (Math.floor(Date.now() / DAY) + 1) * DAY,
              problem(429, "Daily hosted write capacity reached"),
            )
          if (taken === "unavailable") return problem(503, "Hosting budget unavailable")
          await this.clear(until)
          return ok()
        }
        if (pathname === "/__admin/reset") return ok()
        return Response.json({
          loaded: [],
          writes: 0,
          bytes: 0,
          namespaces: 0,
          callsToday: 0,
          state: "pending",
          retentionDays: parseRetention(request.headers.get("x-emulates-retention")),
          limits: FLEET_LIMITS,
        })
      }
      if (Number(request.headers.get("x-emulates-tier") ?? 100) <= 10)
        return retryAt(
          (Math.floor(now / DAY) + 1) * DAY,
          problem(429, "New fleets paused", "new_fleets_paused"),
        )
      const usage = initialState()
      usage.template = request.headers.get("x-emulates-template") ?? "empty"
      usage.retentionDays = parseRetention(request.headers.get("x-emulates-retention"))
      if (shard && shardPattern.test(shard)) usage.shard = shard
      const refused = await this.cost(
        usage,
        shard ?? undefined,
        source,
        0,
        ALLOCATION_ROWS,
        usage.retentionDays === 45 || usage.retentionDays === 0,
      )
      if (refused) return refused
      const admin = await digest(owner)
      await this.schedule(now, usage)
      storage.transactionSync(() => {
        ensureFleetTable(sql)
        sql.exec(
          "INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)",
          admin.buffer,
          now,
          JSON.stringify(usage),
        )
      })
      row = this.read()
    }
    if (!row && !deep) return missing()
    if (name === null) {
      const token = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1]
      if (!token) return problem(401, "Admin token required")
      const expected = row ? new Uint8Array(row.admin) : deep ? deep.admin : undefined
      const actual = await digest(token)
      if (!expected?.length || !equalBytes(actual, expected))
        return problem(401, "Invalid admin token")
      if (pathname === "/__admin/delete" && request.method === "DELETE") {
        // Give the stored bytes back now. A failure only waits for the lease to end.
        let meta: FleetState | undefined
        let releaseShard: string | undefined
        let fallbackRemote: { bytes: number; shard?: string } | undefined
        try {
          meta = row ? readState(row.usage) : deep?.usage
          const held = meta?.lease
          releaseShard = meta?.shard ?? (shard && shardPattern.test(shard) ? shard : undefined)
          if (held && releaseShard && shardPattern.test(releaseShard))
            await lease(this.budget, releaseShard, undefined, held, "release", Date.now())
        } catch {
          // Recover accounting metadata defensively if row.usage is a corrupt or future format.
          if (row) {
            try {
              const raw = JSON.parse(row.usage) as Record<string, unknown>
              const rawShard =
                typeof raw.shard === "string" && shardPattern.test(raw.shard)
                  ? raw.shard
                  : shard && shardPattern.test(shard)
                    ? shard
                    : undefined
              const rawR2 =
                typeof raw.r2Bytes === "number" &&
                Number.isSafeInteger(raw.r2Bytes) &&
                raw.r2Bytes > 0
                  ? raw.r2Bytes
                  : 0
              releaseShard = rawShard
              if (rawR2 > 0 || raw.cold || raw.backing)
                fallbackRemote = { bytes: rawR2, ...(rawShard ? { shard: rawShard } : {}) }
              const rawLease = raw.lease as Record<string, unknown> | undefined
              if (
                rawLease &&
                typeof rawLease === "object" &&
                Number.isSafeInteger(rawLease.bytes) &&
                Number.isSafeInteger(rawLease.until) &&
                rawShard
              ) {
                await lease(
                  this.budget,
                  rawShard,
                  undefined,
                  { bytes: Number(rawLease.bytes), until: Number(rawLease.until) },
                  "release",
                  Date.now(),
                ).catch(() => {})
              }
            } catch {
              /* fall through to clear() */
            }
          }
        }
        await this.clear(
          until,
          meta,
          deep
            ? { bytes: deep.compressedBytes, ...(releaseShard ? { shard: releaseShard } : {}) }
            : fallbackRemote,
        )
        return ok()
      }
    }
    let usage: FleetState
    try {
      const rawUsage = row ? readState(row.usage) : deep ? structuredClone(deep.usage) : undefined
      if (!rawUsage) return missing()
      usage = rawUsage
    } catch {
      // The authenticated DELETE above remains available for recovery.
      return problem(503, "Fleet state unavailable")
    }
    let effectiveUsedAt: number
    if (row) {
      effectiveUsedAt = this.syncCounts(usage, row.usedAt, now)
    } else {
      this.syncCounts(usage, undefined, now)
      effectiveUsedAt = deep?.usedAt ?? now
    }
    if (
      row &&
      !this.isPermanent(usage) &&
      effectiveUsedAt + (usage.retentionDays || 7) * DAY <= now
    ) {
      if (usage.lease) {
        try {
          await lease(
            this.budget,
            usage.shard ?? shardFor(this.ctx.id.toString()),
            undefined,
            usage.lease,
            "release",
            Date.now(),
          )
        } catch {
          /* lease expires naturally */
        }
      }
      await this.clear(0, usage)
      return missing()
    }
    const save = () => {
      if (!row) return
      sql.exec(
        "UPDATE fleet SET usedAt=max(usedAt,?), usage=?",
        request.headers.has("upgrade") ? now + 900000 : now,
        JSON.stringify(usage),
      )
      this.memCounts = {
        day: usage.day,
        daily: usage.daily,
        minute: usage.minute,
        calls: usage.calls,
        usedAt: now,
        unflushed: 0,
        savedAt: now,
      }
    }
    const blobs = documents(storage)
    const activeShard = usage.shard ?? (shard && shardPattern.test(shard) ? shard : undefined)
    if (name === null) {
      if (pathname === "/__admin/status" && request.method === "GET") {
        const callsToday = usage.daily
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
          callsToday,
          state: deep ? "archived" : usage.cold && usage.cold !== "pending" ? "cold" : "active",
          retentionDays: usage.retentionDays ?? 7,
          limits: FLEET_LIMITS,
          ...(deep ? { archived: true } : {}),
        })
      }
      if (pathname !== "/__admin/reset" || request.method !== "POST")
        return problem(404, "Unknown control")
      if (namespace === "default") this.tcp.close()
      for (const [key, entry] of this.warm)
        if (key.startsWith(`${namespace}/`)) {
          this.retire(entry)
          this.warm.delete(key)
        }
      const prefix = `${namespace}/`
      if (deep) {
        if (
          !deep.usage.namespaces.includes(namespace) &&
          !Object.keys(deep.usage.sizes).some((k) => k.startsWith(prefix))
        )
          return ok()
        const nextUsage = structuredClone(deep.usage)
        for (const key of Object.keys(nextUsage.sizes)) {
          if (!key.startsWith(prefix)) continue
          delete nextUsage.sizes[key]
          delete nextUsage.hashes[key]
        }
        nextUsage.namespaces = nextUsage.namespaces.filter((n) => n !== namespace)
        nextUsage.shard = activeShard ?? shardFor(this.ctx.id.toString())
        delete nextUsage.cold
        nextUsage.backing = deep.digest
        nextUsage.r2Bytes = deep.compressedBytes
        nextUsage.archiveVersion = 2
        const nextTotal = bytes(nextUsage)
        const refused = await this.cost(
          nextUsage,
          nextUsage.shard,
          source,
          nextTotal,
          rowsFor(nextTotal) + ALLOCATION_ROWS,
        )
        if (refused) return refused
        await this.schedule(now, nextUsage)
        storage.transactionSync(() => {
          if (this.read()) return
          ensureFleetTable(sql)
          for (const [key, data] of deep.parts) {
            if (!key.startsWith(prefix)) blobs.write(key, data)
          }
          sql.exec(
            "INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)",
            exactBuffer(deep.admin),
            now,
            JSON.stringify(nextUsage),
          )
        })
        await storage.sync()
        try {
          await this.archive.forReset(nextUsage)
        } catch {
          return problem(503, "Archive temporarily unavailable")
        }
        return ok()
      }
      try {
        await this.archive.forReset(usage)
      } catch {
        return problem(503, "Archive temporarily unavailable")
      }
      storage.transactionSync(() => {
        for (const key of Object.keys(usage.sizes)) {
          if (!key.startsWith(prefix)) continue
          blobs.delete(key)
          delete usage.sizes[key]
          delete usage.hashes[key]
        }
        usage.namespaces = usage.namespaces.filter((n) => n !== namespace)
        if (activeShard && !usage.shard) usage.shard = activeShard
        save()
      })
      if (await this.renew(usage, activeShard ?? null, source)) save()
      await this.schedule(now, usage)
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
        ((pathname === "/__admin" ||
          pathname.startsWith("/__admin/") ||
          (pathname.startsWith("/_") &&
            !(name === "airtable" && pathname.startsWith("/__airtable/attachments/")))) &&
          !adminCall) ||
        request.headers.has("upgrade"))
    )
      return problem(404, "Unknown service path")
    // A namespace that never used the service has sent nothing: answer without loading it.
    if (outbox && !usage.sizes[`${namespace}/${name}`] && !this.warm.has(`${namespace}/${name}`))
      return Response.json({ messages: [] })
    // MinIO's bucket notification listener streams until the client leaves: never on a
    // host that answers within 3 seconds.
    if (name === "s3" && new URL(request.url).searchParams.has("events"))
      return problem(501, "S3 bucket notification listeners are not supported on hosted fleets")
    if (
      name === "stripe" &&
      !adminCall &&
      (!/^\/v1\/[a-z0-9_]+(?:\/|$)/.test(pathname) || pathname.startsWith("/v1/webhook_endpoints"))
    )
      return problem(403, "Only Stripe API calls without webhook registration are supported")
    const day = usage.day
    const minute = usage.minute
    if (usage.daily >= 2000 || usage.calls >= 120) {
      const until = usage.daily >= 2000 ? (day + 1) * DAY : (minute + 1) * 60_000
      const response = problem(429, "Fleet request limit reached")
      response.headers.set("retry-after", String(Math.ceil((until - now) / 1000)))
      // Internal: lets the gateway cache this denial. Emulated vendor 429s lack it.
      response.headers.set("x-emulates-limit", "fleet")
      return response
    }
    let namespaceAdded = false
    if (!usage.namespaces.includes(namespace)) {
      if (usage.namespaces.length >= 20) return problem(429, "Namespace limit reached")
      usage.namespaces.push(namespace)
      namespaceAdded = true
    }
    usage.daily++
    usage.calls++
    if (deep) {
      deep.usage.day = usage.day
      deep.usage.daily = usage.daily
      deep.usage.minute = usage.minute
      deep.usage.calls = usage.calls
      if (namespaceAdded && !deep.usage.namespaces.includes(namespace))
        deep.usage.namespaces.push(namespace)
    }
    const leaseRenewed = row ? await this.renew(usage, activeShard ?? null, source) : false
    if (tcp) {
      if (row) save()
      try {
        if (!activeShard || !shardPattern.test(activeShard))
          return problem(403, "Missing TCP admission")
        if (offered !== undefined && !source) return problem(403, "Invalid TCP source")
        let tier = Number(request.headers.get("x-emulates-tier") ?? 100)
        let credit = Number(request.headers.get("x-emulates-tcp-credit") ?? 0)
        // Unsigned keys cannot be checked at the edge. Admit them only now that the
        // fleet is known to exist, so guessed keys never spend the shared pool.
        if (request.headers.get("x-emulates-admitted") !== "1") {
          const decision = await admitTcp(this.budget, activeShard, source)
          if (!decision.ok) return decision
          tier = Number(decision.headers.get("x-tier") ?? 0)
          credit = Number(decision.headers.get("x-tcp-credit") ?? 0)
        }
        return this.tcp.connect(name, activeShard, tier, source, credit)
      } catch {
        return problem(503, "TCP service unavailable")
      }
    }
    // Refuse unsupported or over-quota calls before fetching private data.
    let archived: Map<string, Uint8Array> | undefined
    if (deep) {
      archived = deep.parts
    } else if (usage.cold || usage.r2Op || usage.r2EraseOp) {
      try {
        archived = await this.archive.thaw(usage)
      } catch {
        return problem(503, "Archive temporarily unavailable")
      }
    }
    const headers = new Headers(request.headers)
    const trustedBasePath = headers.get("x-emulates-base-path")
    for (const header of [...headers.keys()])
      if (header.startsWith("x-emulates-")) headers.delete(header)
    if (adminCall) headers.delete("authorization")
    if (trustedBasePath && basePathPattern.test(trustedBasePath))
      headers.set("x-emulates-base-path", trustedBasePath)
    headers.set("x-emulates-service", name)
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
    const persistCounts = () => {
      if (!row) return
      const unflushed = (this.memCounts?.unflushed ?? 0) + 1
      const savedAt = this.memCounts?.savedAt ?? row.usedAt
      if (
        namespaceAdded ||
        leaseRenewed ||
        usage.calls >= 120 ||
        usage.daily >= 2000 ||
        unflushed >= 32 ||
        now - savedAt >= 3_600_000 ||
        now - row.usedAt >= 3_600_000
      )
        save()
      else
        this.memCounts = {
          day: usage.day,
          daily: usage.daily,
          minute: usage.minute,
          calls: usage.calls,
          usedAt: now,
          unflushed,
          savedAt,
        }
    }
    try {
      let result: Awaited<ReturnType<typeof entry.run>>
      try {
        result = await entry.run(new Request(request, { headers }))
      } catch {
        persistCounts()
        return entry.failed()
          ? problem(503, "Stored state unavailable. Reset this namespace to discard it.")
          : problem(502, "Emulator request failed")
      }
      const { change, response } = result
      if (!response || response.status >= 500) {
        persistCounts()
        return problem(
          response?.status ?? 502,
          response ? "Emulator request failed" : "Response exceeds 1 MiB",
        )
      }
      if (change) {
        const prevBytes = bytes(usage)
        const total = prevBytes - (usage.sizes[key] ?? 0) + change.data.length
        if (total > MAX_STATE) {
          persistCounts()
          return problem(507, "Fleet exceeds 5 MB. Reset a namespace to free space.")
        }
        const rowsNeeded = rowsFor(change.data.length) + (deep ? ALLOCATION_ROWS : 0)
        const refused = await this.cost(usage, activeShard, source, total, rowsNeeded)
        if (refused) {
          persistCounts()
          return refused
        }
        if (deep) {
          usage.r2Bytes = deep.compressedBytes
          usage.archiveVersion = 2
          usage.shard = activeShard ?? shardFor(this.ctx.id.toString())
        }
        usage.sizes[key] = change.data.length
        usage.hashes[key] = change.hash
        usage.writes++
        // The alarm re-arms itself from usedAt. Reschedule only when this write changes
        // which alarm is due: a wake from the archive, or the first byte past the cooling
        // threshold. Every setAlarm is a billed write.
        if (deep || usage.cold || (prevBytes < this.archive.min && total >= this.archive.min))
          await this.schedule(now, usage)
      }
      if (!row && !change) {
        this.warm.set(key, entry)
        return response
      }
      try {
        if (change || !row) {
          storage.transactionSync(() => {
            if (!row && deep && change && !this.read()) {
              ensureFleetTable(sql)
              this.archive.promote(usage, key, deep)
              blobs.write(key, change.data)
              sql.exec(
                "INSERT INTO fleet (admin, usedAt, usage) VALUES (?, ?, ?)",
                exactBuffer(deep.admin),
                now,
                JSON.stringify(usage),
              )
              this.memCounts = {
                day: usage.day,
                daily: usage.daily,
                minute: usage.minute,
                calls: usage.calls,
                usedAt: now,
                unflushed: 0,
                savedAt: now,
              }
            } else {
              // Re-read the live row so a concurrent Postgres commit's partition/lease is preserved.
              const liveRow = this.read()
              if (liveRow && change) {
                const live = readState(liveRow.usage)
                this.archive.promote(live, key)
                blobs.write(key, change.data)
                live.sizes[key] = change.data.length
                live.hashes[key] = change.hash
                live.writes++
                if (!live.namespaces.includes(namespace)) live.namespaces.push(namespace)
                if (activeShard && !live.shard) live.shard = activeShard
                const mergedLease = mergeLease(live.lease, usage.lease)
                if (mergedLease) live.lease = mergedLease
                if (usage.day >= live.day) {
                  live.daily =
                    usage.day === live.day ? Math.max(live.daily, usage.daily) : usage.daily
                  live.day = usage.day
                }
                if (usage.minute >= live.minute) {
                  live.calls =
                    usage.minute === live.minute ? Math.max(live.calls, usage.calls) : usage.calls
                  live.minute = usage.minute
                }
                usage = live
              } else if (change) {
                this.archive.promote(usage, key)
                blobs.write(key, change.data)
              }
              save()
            }
          })
        } else {
          persistCounts()
        }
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
