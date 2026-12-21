import type { DurableObjectState } from "@cloudflare/workers-types"
import { MAX_ARCHIVE_BYTES } from "./archive.js"
import { METER_BLOCK } from "./meter.js"
import { INVALIDATION_WINDOW, month } from "./report.js"
import {
  ARCHIVE_DAILY_GROWTH,
  ARCHIVE_SOFT_RESERVE,
  ARCHIVE_STORAGE,
  EXTENDED,
  ROWS,
  STORAGE,
  TCP_CALLS,
  TCP_SECONDS,
} from "./tcp-budget.js"

const HOUR = 3600000
const DAY = 24 * HOUR
// One source (IPv4 address or IPv6 /48) may spend at most a tenth of any daily pool,
// so no single actor, junk traffic included, can close the service for everyone.
export const SHARE = 10
// Owner status and deletion stay available a little past a spent share.
export const CONTROL_HEADROOM = 100
// Admitted HTTP calls per UTC day at full funding, controls included.
export const HTTP_CALLS = 30_000

// Global HTTP admission and 16 independent TCP shards.
// Synchronous SQLite keeps concurrent callers from spending the last slot twice.
export class Budget {
  private readonly sql
  private readonly storage
  private percent = 100
  private reportMonth: string | undefined
  private reportBudget = 0
  // Persist reservations before issuing credits. Eviction can waste a partial
  // block but cannot grant the same credit twice. Never cache across UTC days.
  private httpDay = -1
  private httpCredits = 0
  private day = -1
  private archiveDay = -1
  private archiveCredits = { uploads: 0, activations: 0 }
  private credits = { calls: 0, seconds: 0 }

  // The stored allowance is the last spend report. A usage cap can only go lower,
  // and it stays until the operator changes it, including across a new UTC month.
  private usageCap() {
    return this.sql
      .exec<{ percent: number }>("SELECT percent FROM usage_cap WHERE id=1")
      .toArray()[0]?.percent
  }
  private automaticPercent() {
    return (
      this.sql.exec<{ percent: number }>("SELECT percent FROM allowance WHERE id=1").toArray()[0]
        ?.percent ?? 100
    )
  }
  private resetAdmission() {
    this.httpCredits = 0
    this.archiveCredits = { uploads: 0, activations: 0 }
    this.credits = { calls: 0, seconds: 0 }
    this.rowsCredits = 0
    this.shareCredits.clear()
  }
  private applyEffective(automatic: number) {
    const cap = this.usageCap()
    const effective = cap === undefined ? automatic : Math.min(automatic, cap)
    if (effective === this.percent) return
    this.percent = effective
    this.resetAdmission()
  }
  private rememberAutomatic(automatic: number) {
    if (this.automaticPercent() !== automatic)
      this.sql.exec(
        "INSERT INTO allowance (id, percent) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET percent=excluded.percent",
        automatic,
      )
    this.applyEffective(automatic)
  }
  private rememberCap(cap: number | undefined) {
    if (cap === undefined) this.sql.exec("DELETE FROM usage_cap WHERE id=1")
    else
      this.sql.exec(
        "INSERT INTO usage_cap (id, percent) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET percent=excluded.percent",
        cap,
      )
    this.applyEffective(this.automaticPercent())
  }
  private ensureCurrentMonth(now: number) {
    if (
      this.reportBudget > 0 &&
      this.reportMonth &&
      this.reportMonth < month(now) &&
      this.automaticPercent() < 100
    )
      this.rememberAutomatic(100)
  }

  private r2Used() {
    return (
      this.sql.exec<{ bytes: number }>("SELECT bytes FROM r2_usage WHERE id=1").toArray()[0]
        ?.bytes ?? 0
    )
  }
  private canSpend(day: number, kind: "calls" | "seconds", count: number) {
    const mem = day === this.day ? this.credits[kind] : 0
    if (mem >= count) return true
    const limit = Math.floor(((kind === "calls" ? TCP_CALLS : this.seconds) * this.percent) / 100)
    const row = this.sql
      .exec<{ day: number; calls: number; seconds: number }>(
        "SELECT day,calls,seconds FROM tcp WHERE id=1",
      )
      .toArray()[0]
    const used = row?.day === day ? row : { calls: 0, seconds: 0 }
    return limit - used[kind] + mem >= count
  }
  private spend(day: number, kind: "calls" | "seconds", count: number) {
    if (day !== this.day) {
      this.day = day
      this.credits = { calls: 0, seconds: 0 }
    }
    if (this.credits[kind] < count) {
      const limit = Math.floor(((kind === "calls" ? TCP_CALLS : this.seconds) * this.percent) / 100)
      const size = kind === "calls" ? 16 : 60
      const row = this.sql
        .exec<{ day: number; calls: number; seconds: number }>(
          "SELECT day,calls,seconds FROM tcp WHERE id=1",
        )
        .toArray()[0]
      const used = row?.day === day ? row : { calls: 0, seconds: 0 }
      const take = Math.min(size, limit - used[kind])
      if (take + this.credits[kind] < count) return false
      used[kind] += take
      this.sql.exec(
        "INSERT INTO tcp (id, day, calls, seconds) VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET day=excluded.day,calls=excluded.calls,seconds=excluded.seconds",
        day,
        used.calls,
        used.seconds,
      )
      this.credits[kind] += take
    }
    this.credits[kind] -= count
    return true
  }

  private readonly seconds: number

  // Metered rows, persisted in blocks of at least 512 before use.
  private rowsDay = -1
  private rowsCredits = 0
  private canRows(day: number, count: number) {
    const mem = day === this.rowsDay ? this.rowsCredits : 0
    if (mem >= count) return true
    const limit = Math.floor((ROWS * this.percent) / 100)
    const used =
      this.sql
        .exec<{ n: number }>("SELECT n FROM meters WHERE kind='rows' AND day=?", day)
        .toArray()[0]?.n ?? 0
    return limit - used + mem >= count
  }
  private rows(day: number, count: number) {
    if (day !== this.rowsDay) {
      this.rowsDay = day
      this.rowsCredits = 0
    }
    if (this.rowsCredits < count) {
      const limit = Math.floor((ROWS * this.percent) / 100)
      const used =
        this.sql
          .exec<{ n: number }>("SELECT n FROM meters WHERE kind='rows' AND day=?", day)
          .toArray()[0]?.n ?? 0
      const take = Math.min(Math.max(512, count), limit - used)
      if (take + this.rowsCredits < count) return false
      this.sql.exec(
        "INSERT INTO meters (kind, day, n) VALUES ('rows', ?, ?) ON CONFLICT(kind) DO UPDATE SET day=excluded.day,n=excluded.n",
        day,
        used + take,
      )
      this.rowsCredits += take
    }
    this.rowsCredits -= count
    return true
  }

  private canArchivePermit(day: number, kind: "uploads" | "activations") {
    if (this.percent <= 10) return false
    if (day === this.archiveDay && this.archiveCredits[kind] > 0) return true
    const exists = this.sql
      .exec("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?", kind)
      .toArray().length
    const row = exists
      ? this.sql
          .exec<{ day: number; n: number }>(`SELECT day,n FROM ${kind} WHERE id=1`)
          .toArray()[0]
      : undefined
    const used = row?.day === day ? row.n : 0
    return used + 15 <= Math.floor((EXTENDED[kind] * this.percent) / 100)
  }

  private takeArchivePermit(day: number, kind: "uploads" | "activations") {
    if (this.percent <= 10) return false
    const limit = EXTENDED[kind]
    if (this.archiveDay !== day) {
      this.archiveDay = day
      this.archiveCredits = { uploads: 0, activations: 0 }
    }
    if (!this.archiveCredits[kind]) {
      this.sql.exec(
        `CREATE TABLE IF NOT EXISTS ${kind}(id INTEGER PRIMARY KEY,day INTEGER,n INTEGER)`,
      )
      const result = this.sql
        .exec(
          `INSERT INTO ${kind} (id, day, n) VALUES (1, ?, 15) ON CONFLICT(id) DO UPDATE SET day=excluded.day,n=CASE WHEN day=excluded.day THEN n+15 ELSE 15 END WHERE day<>excluded.day OR n+15<=? RETURNING n`,
          day,
          Math.floor((limit * this.percent) / 100),
        )
        .toArray()
      if (!result.length) return false
      this.archiveCredits[kind] = 15
    }
    this.archiveCredits[kind]--
    return true
  }

  // Stored bytes are leased until a UTC day, never owned. A Fleet renews its lease
  // while it lives and shrinks it on reset or deletion. A lost release, an expired
  // fleet or a crashed writer is forgotten when its lease ends, so the ceiling can
  // never leak away for good. Renewing bytes already held is always granted.
  private leaseDay = -1
  private commitLease(
    day: number,
    bytes: number,
    until: number,
    held: number,
    prevUntil: number,
    growth: number,
    share: string | null,
  ) {
    if (this.leaseDay !== day) {
      this.leaseDay = day
      this.sql.exec("DELETE FROM leases WHERE day<?", day)
    }
    if (held) this.sql.exec("UPDATE leases SET bytes=max(0,bytes-?) WHERE day=?", held, prevUntil)
    if (bytes)
      this.sql.exec(
        "INSERT INTO leases (day, bytes) VALUES (?, ?) ON CONFLICT(day) DO UPDATE SET bytes=bytes+excluded.bytes",
        until,
        bytes,
      )
    if (growth > 0 && share)
      this.share(`bytes/${share}`, day, STORAGE / SHARE, growth, true, growth)
  }
  private lease(day: number, path: string, share: string | null) {
    const match = /^\/lease\/(\d{1,10})\/(\d{1,6})\/(\d{1,10})\/(\d{1,6})$/.exec(path)
    if (!match) return
    const [bytes, until, prev, prevUntil] = match.slice(1).map(Number) as [
      number,
      number,
      number,
      number,
    ]
    if (bytes > STORAGE || prev > STORAGE || (bytes && (until < day || until > day + 400)))
      return new Response(null, { status: 400 })
    if (this.leaseDay !== day) {
      this.leaseDay = day
      this.sql.exec("DELETE FROM leases WHERE day<?", day)
    }
    const held = prevUntil >= day ? prev : 0
    const growth = bytes - held
    const shareLimit = STORAGE / SHARE
    if (growth > 0) {
      const live =
        this.sql
          .exec<{ n: number }>("SELECT coalesce(sum(bytes),0) AS n FROM leases WHERE day>=?", day)
          .toArray()[0]?.n ?? 0
      // Growth spends a meter block, which bounds lease calls like row calls.
      if (this.percent === 0 || live + growth > STORAGE || !this.rows(day, METER_BLOCK))
        return new Response(null, { status: 429, headers: { "retry-after": "3600" } })
      if (share && !this.share(`bytes/${share}`, day, shareLimit, growth, false, growth))
        return new Response(null, {
          status: 429,
          headers: { "retry-after": String(Math.ceil(((day + 1) * DAY - Date.now()) / 1000)) },
        })
    }
    this.commitLease(day, bytes, until, held, prevUntil, growth, share)
    return new Response(null, { status: 204 })
  }

  // Per-source credits, reserved in SQLite before use exactly like the pools.
  // Eviction can waste a partial block but never grants the same credit twice.
  private shareDay = -1
  private readonly shareCredits = new Map<string, number>()
  private share(
    key: string,
    day: number,
    limit: number,
    count: number,
    commit: boolean,
    block = 16,
  ) {
    if (this.shareDay !== day) {
      this.shareDay = day
      this.shareCredits.clear()
      this.sql.exec("DELETE FROM shares WHERE day<?", day)
    }
    const credits = this.shareCredits.get(key) ?? 0
    if (credits >= count) {
      if (commit) this.shareCredits.set(key, credits - count)
      return true
    }
    const used =
      this.sql
        .exec<{ n: number }>("SELECT n FROM shares WHERE key=? AND day=?", key, day)
        .toArray()[0]?.n ?? 0
    const take = Math.min(Math.max(block, count), limit - used)
    if (take + credits < count) return false
    if (!commit) return true
    this.sql.exec(
      "INSERT INTO shares (key, day, n) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET day=excluded.day,n=excluded.n",
      key,
      day,
      used + take,
    )
    // Bounded memory: forgetting credits only ever under-admits.
    if (this.shareCredits.size >= 8192) this.shareCredits.clear()
    this.shareCredits.set(key, credits + take - count)
    return true
  }

  constructor(ctx: DurableObjectState, env?: { FLEET_RETENTION_DAYS?: string }) {
    // With extended or permanent retention, leave 20% of included duration for HTTP,
    // admission, archiving, expiry and other non-session activity.
    this.seconds =
      env?.FLEET_RETENTION_DAYS === "45" || env?.FLEET_RETENTION_DAYS === "forever"
        ? EXTENDED.seconds
        : TCP_SECONDS
    this.storage = ctx.storage
    this.sql = ctx.storage.sql
    this.sql.exec("CREATE TABLE IF NOT EXISTS allowance(id INTEGER PRIMARY KEY, percent INTEGER)")
    this.sql.exec("CREATE TABLE IF NOT EXISTS usage_cap(id INTEGER PRIMARY KEY, percent INTEGER)")
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS public_report(id INTEGER PRIMARY KEY, updated INTEGER, data TEXT)",
    )
    const automatic =
      this.sql.exec<{ percent: number }>("SELECT percent FROM allowance WHERE id=1").toArray()[0]
        ?.percent ?? 100
    const cap = this.sql
      .exec<{ percent: number }>("SELECT percent FROM usage_cap WHERE id=1")
      .toArray()[0]?.percent
    this.percent = cap === undefined ? automatic : Math.min(automatic, cap)
    const savedReport = this.sql
      .exec<{ updated: number; data: string }>("SELECT updated,data FROM public_report WHERE id=1")
      .toArray()[0]
    if (savedReport) {
      this.reportMonth = month(savedReport.updated)
      try {
        const parsed = savedReport.data
          ? (JSON.parse(savedReport.data) as { budget?: unknown })
          : undefined
        if (typeof parsed?.budget === "number") this.reportBudget = parsed.budget
      } catch {
        /* malformed stored report leaves budget at 0 */
      }
    }
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS tcp (id INTEGER PRIMARY KEY, day INTEGER, calls INTEGER, seconds INTEGER)",
    )
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS quota (day INTEGER PRIMARY KEY, calls INTEGER, creates INTEGER)",
    )
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS sources (hash TEXT PRIMARY KEY, hour INTEGER, n INTEGER)",
    )
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS shares (key TEXT PRIMARY KEY, day INTEGER, n INTEGER)",
    )
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS meters (kind TEXT PRIMARY KEY, day INTEGER, n INTEGER)",
    )
    this.sql.exec("CREATE TABLE IF NOT EXISTS leases (day INTEGER PRIMARY KEY, bytes INTEGER)")
    this.sql.exec("CREATE TABLE IF NOT EXISTS r2_usage (id INTEGER PRIMARY KEY, bytes INTEGER)")
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS r2_ops (op TEXT PRIMARY KEY, day INTEGER, delta INTEGER, reverted INTEGER)",
    )
  }

  private r2OpsDay = -1

  async fetch(request: Request) {
    const path = new URL(request.url).pathname
    if (
      request.method === "POST" &&
      (path === "/usage/clear" || /^\/usage\/(0|10|25|50|100)$/.test(path))
    ) {
      let parsed: { usage?: unknown }
      try {
        parsed = JSON.parse(await request.text()) as { usage?: unknown }
      } catch {
        return new Response(null, { status: 400 })
      }
      if (path === "/usage/clear") {
        if (parsed.usage !== null) return new Response(null, { status: 400 })
        this.rememberCap(undefined)
      } else {
        const cap = Number(path.slice(7))
        if (parsed.usage !== cap) return new Response(null, { status: 400 })
        this.rememberCap(cap)
      }
      return new Response(null, { status: 204 })
    }
    if (request.method === "POST" && path === "/allowance/unavailable") {
      const body = await request.text()
      let checked: number
      try {
        checked = JSON.parse(body).checked
      } catch {
        return new Response(null, { status: 400 })
      }
      // Row 1 remains the last good allowance. Row 2 records diagnostics only.
      this.sql.exec(
        "INSERT INTO public_report (id, updated, data) VALUES (2, ?, ?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,data=excluded.data WHERE updated<=excluded.updated",
        checked,
        body,
      )
      return new Response(null, { status: 204 })
    }
    if (request.method === "POST" && /^\/allowance\/(0|10|25|50|100)$/.test(path)) {
      const next = Number(path.slice(11))
      const body = await request.text()
      let parsed: { updated?: number; budget?: unknown } | undefined
      try {
        parsed = body ? (JSON.parse(body) as { updated?: number; budget?: unknown }) : undefined
      } catch {
        return new Response(null, { status: 400 })
      }
      const updated = parsed?.updated ?? Date.now()
      const saved = this.sql
        .exec(
          "INSERT INTO public_report (id, updated, data) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,data=excluded.data WHERE updated<=excluded.updated RETURNING id",
          updated,
          body,
        )
        .toArray()
      if (!saved.length) return new Response(null, { status: 409 })
      if (typeof parsed?.budget === "number") {
        this.reportMonth = month(updated)
        this.reportBudget = parsed.budget
      } else {
        this.reportMonth = undefined
        this.reportBudget = 0
      }
      this.rememberAutomatic(next)
      return new Response(null, { status: 204 })
    }
    if (path === "/tier") {
      this.ensureCurrentMonth(Date.now())
      return new Response(null, { status: 204, headers: { "x-tier": String(this.percent) } })
    }
    if (path === "/healthz") {
      this.sql.exec("SELECT 1 FROM quota LIMIT 1").toArray()
      return new Response(null, { status: 204 })
    }
    const now = Date.now()
    this.ensureCurrentMonth(now)
    const day = Math.floor(now / DAY)
    if (path === "/invalidate") {
      this.sql.exec("CREATE TABLE IF NOT EXISTS dirty(id INTEGER PRIMARY KEY, at INTEGER)")
      this.sql.exec(
        "INSERT INTO dirty (id, at) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET at=excluded.at WHERE at<excluded.at-?",
        now,
        INVALIDATION_WINDOW,
      )
      return new Response(null, { status: 202 })
    }
    if (path === "/report") {
      const dirty = this.sql
        .exec("SELECT name FROM sqlite_master WHERE type='table' AND name='dirty'")
        .toArray().length
        ? this.sql.exec<{ at: number }>("SELECT at FROM dirty WHERE id=1").toArray()[0]?.at
        : undefined
      const rows = this.sql
        .exec<{ id: number; updated: number; data: string }>(
          "SELECT id,updated,data FROM public_report ORDER BY id",
        )
        .toArray()
      const row = rows.find((r) => r.id === 1)
      const outage = rows.find((r) => r.id === 2 && r.updated > (row?.updated ?? 0))
      const used =
        this.sql.exec<{ calls: number }>("SELECT calls FROM quota WHERE day=?", day).toArray()[0]
          ?.calls ?? 0
      const cap = this.usageCap()
      const safeParse = (raw: string | undefined) => {
        if (!raw) return {}
        try {
          return JSON.parse(raw) as Record<string, unknown>
        } catch {
          return {}
        }
      }
      const latest = safeParse(row?.data)
      // Sponsorships reconcile independently of the provider billing period.
      // Keep a single top-level snapshot for the gateway privacy filter.
      const { support, ...billing } = outage ? safeParse(outage.data) : {}
      return Response.json({
        ...latest,
        support: outage ? support : latest.support,
        billing: outage ? billing : undefined,
        percent: this.percent,
        ...(cap === undefined ? {} : { usage: cap }),
        dirty,
        sampled: now,
        httpRemaining: Math.max(0, (HTTP_CALLS * this.percent) / 100 - used),
        httpLimit: (HTTP_CALLS * this.percent) / 100,
        tcpSeconds: 16 * Math.floor((this.seconds * this.percent) / 100),
        tcpLimit: 16 * Math.floor((TCP_CALLS * this.percent) / 100),
      })
    }
    const hour = Math.floor(now / HOUR)
    if (path === "/archive" || path === "/activate") {
      const kind = path === "/archive" ? "uploads" : "activations"
      // 16 shards x 900 grants x 31 days stays well inside the 1M free R2 PUTs.
      // Persist blocks before issuing permits.
      return new Response(null, { status: this.takeArchivePermit(day, kind) ? 204 : 429 })
    }
    const source = request.headers.get("source")
    const accepted = () =>
      new Response(null, { status: 204, headers: { "x-tier": String(this.percent) } })
    const deny = (until: number, global = false, headers: Record<string, string> = {}) =>
      new Response(JSON.stringify({ error: "Rate limit exceeded", code: "rate_limited" }), {
        status: 429,
        headers: {
          "content-type": "application/json",
          "retry-after": String(Math.max(1, Math.ceil((until - now) / 1000))),
          ...(global ? { "closed-until": String(until) } : {}),
          ...headers,
        },
      })
    const share = request.headers.get("share")
    const denyShare = (extra: Record<string, string> = {}) => {
      const response = deny((day + 1) * DAY, false, extra)
      response.headers.set("share-until", String((day + 1) * DAY))
      return response
    }
    if (request.method === "POST" && path === "/charge") {
      let body: {
        activate?: boolean
        lease?: { bytes: number; until: number; prev: number; prevUntil: number }
        rows?: number
      }
      try {
        body = (await request.json()) as typeof body
      } catch {
        return new Response(null, { status: 400 })
      }
      const leaseSpec = body.lease
      const baseRows = body.rows ?? 0
      if (
        !Number.isSafeInteger(baseRows) ||
        baseRows < 0 ||
        baseRows > 4096 ||
        (leaseSpec &&
          (!Number.isSafeInteger(leaseSpec.bytes) ||
            !Number.isSafeInteger(leaseSpec.until) ||
            !Number.isSafeInteger(leaseSpec.prev) ||
            !Number.isSafeInteger(leaseSpec.prevUntil) ||
            leaseSpec.bytes < 0 ||
            leaseSpec.prev < 0 ||
            leaseSpec.bytes > STORAGE ||
            leaseSpec.prev > STORAGE ||
            (leaseSpec.bytes > 0 && (leaseSpec.until < day || leaseSpec.until > day + 400))))
      )
        return new Response(null, { status: 400 })
      return this.storage.transactionSync(() => {
        if (body.activate && !this.canArchivePermit(day, "activations"))
          return deny(now + 60000, false, { "x-charge-reason": "activate" })
        if (body.activate && this.r2Used() >= ARCHIVE_SOFT_RESERVE)
          return new Response(null, {
            status: 507,
            headers: { "retry-after": "3600", "x-charge-reason": "r2-storage" },
          })
        const held = leaseSpec && leaseSpec.prevUntil >= day ? leaseSpec.prev : 0
        const growth = leaseSpec ? leaseSpec.bytes - held : 0
        const leaseShareLimit = STORAGE / SHARE
        if (leaseSpec && growth > 0) {
          if (this.percent === 0)
            return new Response(null, {
              status: 429,
              headers: { "retry-after": "3600", "x-charge-reason": "storage" },
            })
          const live =
            this.sql
              .exec<{ n: number }>(
                "SELECT coalesce(sum(bytes),0) AS n FROM leases WHERE day>=?",
                day,
              )
              .toArray()[0]?.n ?? 0
          if (live + growth > STORAGE)
            return new Response(null, {
              status: 507,
              headers: { "retry-after": "3600", "x-charge-reason": "storage" },
            })
          if (share && !this.share(`bytes/${share}`, day, leaseShareLimit, growth, false, growth))
            return denyShare({ "x-charge-reason": "storage" })
        }
        const totalRows = baseRows + (leaseSpec && growth > 0 ? METER_BLOCK : 0)
        const rowsShareLimit = Math.floor((ROWS * this.percent) / 100 / SHARE)
        if (totalRows > 0) {
          if (this.percent === 0) return deny(now + 60000, false, { "x-charge-reason": "rows" })
          if (share && !this.share(`rows/${share}`, day, rowsShareLimit, totalRows, false, 512))
            return denyShare({ "x-charge-reason": "rows" })
          if (!this.canRows(day, totalRows))
            return deny((day + 1) * DAY, false, { "x-charge-reason": "rows" })
        }
        if (body.activate) this.takeArchivePermit(day, "activations")
        if (leaseSpec)
          this.commitLease(
            day,
            leaseSpec.bytes,
            leaseSpec.until,
            held,
            leaseSpec.prevUntil,
            growth,
            share,
          )
        if (totalRows > 0) {
          this.rows(day, totalRows)
          if (share) this.share(`rows/${share}`, day, rowsShareLimit, totalRows, true, 512)
        }
        return accepted()
      })
    }
    if (request.method === "POST" && path === "/r2-archive") {
      let body: {
        bytes?: number
        prev?: number
        permit?: boolean
        op?: string
        revert?: string
      }
      try {
        body = (await request.json()) as typeof body
      } catch {
        return new Response(null, { status: 400 })
      }
      const opPattern = /^[a-f0-9-]{8,64}$/
      if (this.r2OpsDay !== day) {
        this.r2OpsDay = day
        this.sql.exec("DELETE FROM r2_ops WHERE day<?", day - 7)
      }
      if (body.revert !== undefined) {
        const revertOp = body.revert
        if (typeof revertOp !== "string" || !opPattern.test(revertOp))
          return new Response(null, { status: 400 })
        return this.storage.transactionSync(() => {
          const existing = this.sql
            .exec<{ delta: number; reverted: number }>(
              "SELECT delta, reverted FROM r2_ops WHERE op=?",
              revertOp,
            )
            .toArray()[0]
          if (!existing) {
            this.sql.exec(
              "INSERT INTO r2_ops (op, day, delta, reverted) VALUES (?, ?, 0, 1)",
              revertOp,
              day,
            )
            return accepted()
          }
          if (existing.reverted === 1) return accepted()
          const current = this.r2Used()
          const next = Math.max(0, current - existing.delta)
          this.sql.exec(
            "INSERT INTO r2_usage (id, bytes) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET bytes=excluded.bytes",
            next,
          )
          this.sql.exec("UPDATE r2_ops SET reverted=1 WHERE op=?", revertOp)
          return accepted()
        })
      }
      if (body.op !== undefined && (typeof body.op !== "string" || !opPattern.test(body.op)))
        return new Response(null, { status: 400 })
      const maxArchive = MAX_ARCHIVE_BYTES
      if (
        !Number.isSafeInteger(body.bytes) ||
        !Number.isSafeInteger(body.prev) ||
        (body.bytes as number) < 0 ||
        (body.prev as number) < 0 ||
        (body.bytes as number) > maxArchive ||
        (body.prev as number) > maxArchive
      )
        return new Response(null, { status: 400 })
      const targetBytes = body.bytes as number
      const prevBytes = body.prev as number
      const opKey = body.op
      return this.storage.transactionSync(() => {
        if (opKey !== undefined) {
          const existing = this.sql
            .exec<{ reverted: number }>("SELECT reverted FROM r2_ops WHERE op=?", opKey)
            .toArray()[0]
          if (existing) {
            if (existing.reverted === 0) return accepted()
            return new Response(null, { status: 409 })
          }
        }
        const growth = targetBytes - prevBytes
        if (body.permit && !this.canArchivePermit(day, "uploads"))
          return deny(now + 60000, false, { "x-charge-reason": "archive" })
        if (growth > 0 && this.percent === 0)
          return deny(now + 60000, false, { "x-charge-reason": "r2-storage" })
        const current = this.r2Used()
        const next = Math.max(0, current + growth)
        if (growth > 0 && prevBytes === 0 && next > ARCHIVE_SOFT_RESERVE)
          return new Response(null, {
            status: 507,
            headers: { "retry-after": "3600", "x-charge-reason": "r2-storage" },
          })
        if (growth > 0 && next > ARCHIVE_STORAGE)
          return new Response(null, {
            status: 507,
            headers: { "retry-after": "3600", "x-charge-reason": "r2-storage" },
          })
        let nextGrowth: number | undefined
        if (growth > 0) {
          const usedGrowth =
            this.sql
              .exec<{ n: number }>("SELECT n FROM meters WHERE kind='r2_growth' AND day=?", day)
              .toArray()[0]?.n ?? 0
          if (usedGrowth + growth > ARCHIVE_DAILY_GROWTH)
            return deny((day + 1) * DAY, false, { "x-charge-reason": "r2-growth" })
          nextGrowth = usedGrowth + growth
        }
        if (body.permit) this.takeArchivePermit(day, "uploads")
        if (nextGrowth !== undefined)
          this.sql.exec(
            "INSERT INTO meters (kind, day, n) VALUES ('r2_growth', ?, ?) ON CONFLICT(kind) DO UPDATE SET day=excluded.day,n=excluded.n",
            day,
            nextGrowth,
          )
        this.sql.exec(
          "INSERT INTO r2_usage (id, bytes) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET bytes=excluded.bytes",
          next,
        )
        if (opKey !== undefined)
          this.sql.exec(
            "INSERT INTO r2_ops (op, day, delta, reverted) VALUES (?, ?, ?, 0)",
            opKey,
            day,
            next - current,
          )
        return accepted()
      })
    }
    if (path.startsWith("/lease/")) return this.lease(day, path, share) ?? deny(now + 60000)
    // A paused service is closed for everyone: say so, so gateways stop asking for a minute
    // instead of sending every denied request to this singleton.
    if ((this.percent === 0 && path !== "/control") || (source && this.percent <= 10))
      return deny(now + 60000, this.percent === 0)
    const rows = /^\/rows\/([1-9]\d{0,3})$/.exec(path)
    if (rows) {
      const count = Number(rows[1])
      const limit = Math.floor((ROWS * this.percent) / 100 / SHARE)
      if (share && !this.share(`rows/${share}`, day, limit, count, false, 512)) return denyShare()
      if (!this.rows(day, count)) return deny((day + 1) * DAY)
      if (share) this.share(`rows/${share}`, day, limit, count, true, 512)
      return accepted()
    }
    if (path === "/tcp" && request.headers.get("x-include-second") === "1") {
      const callsLimit = Math.floor((TCP_CALLS * this.percent) / 100 / SHARE)
      const secondsLimit = Math.floor((this.seconds * this.percent) / 100 / SHARE)
      if (share && !this.share(`calls/${share}`, day, callsLimit, 1, false, 16)) return denyShare()
      if (share && !this.share(`seconds/${share}`, day, secondsLimit, 1, false, 60))
        return denyShare()
      if (!this.canSpend(day, "calls", 1) || !this.canSpend(day, "seconds", 1))
        return deny(Math.min((day + 1) * DAY, now + 60000), true)
      this.spend(day, "calls", 1)
      this.spend(day, "seconds", 1)
      if (share) {
        this.share(`calls/${share}`, day, callsLimit, 1, true, 16)
        this.share(`seconds/${share}`, day, secondsLimit, 1, true, 60)
      }
      return new Response(null, {
        status: 204,
        headers: { "x-tier": String(this.percent), "x-tcp-credit": "1000" },
      })
    }
    if (
      path === "/tcp" ||
      path === "/seconds/1" ||
      path === "/seconds/5" ||
      path === "/seconds/15"
    ) {
      const kind = path === "/tcp" ? "calls" : "seconds"
      const count = kind === "calls" ? 1 : Number(path.slice(9))
      const pool = kind === "calls" ? TCP_CALLS : this.seconds
      const limit = Math.floor((pool * this.percent) / 100 / SHARE)
      const key = `${kind}/${share}`
      const block = kind === "calls" ? 16 : 60
      if (share && !this.share(key, day, limit, count, false, block)) return denyShare()
      if (!this.spend(day, kind, count)) return deny(Math.min((day + 1) * DAY, now + 60000), true)
      if (share) this.share(key, day, limit, count, true, block)
      return accepted()
    }
    const blockMatch = /^\/block\/(1[0-6]|[1-9])$/.exec(path)
    if (blockMatch && !source)
      return this.admitHttp(
        day,
        hour,
        now,
        Number(blockMatch[1]),
        share,
        null,
        false,
        true,
        deny,
        denyShare,
        accepted,
      )
    if (path === "/" || path === "/control")
      return this.admitHttp(
        day,
        hour,
        now,
        1,
        share,
        source,
        path === "/control",
        false,
        deny,
        denyShare,
        accepted,
      )
    return new Response(null, { status: 404 })
  }

  // Reserve before serving. Lose at most 15 HTTP calls on eviction.
  // Creation and source checks always go through SQLite.
  private admitHttp(
    day: number,
    hour: number,
    now: number,
    requested: number,
    share: string | null,
    source: string | null,
    control: boolean,
    blockMode: boolean,
    deny: (until: number, global?: boolean) => Response,
    denyShare: () => Response,
    accepted: () => Response,
  ) {
    if (this.httpDay !== day) {
      this.httpDay = day
      this.httpCredits = 0
    }
    const cap = Math.floor((HTTP_CALLS * this.percent) / 100)
    const shareLimit = Math.floor(cap / SHARE) + (control ? CONTROL_HEADROOM : 0)
    const key = `http/${share}`
    let shareAvail = requested
    if (share) {
      if (this.shareDay !== day) {
        this.shareDay = day
        this.shareCredits.clear()
        this.sql.exec("DELETE FROM shares WHERE day<?", day)
      }
      const memShare = this.shareCredits.get(key) ?? 0
      if (memShare >= requested) shareAvail = memShare
      else {
        const usedShare =
          this.sql
            .exec<{ n: number }>("SELECT n FROM shares WHERE key=? AND day=?", key, day)
            .toArray()[0]?.n ?? 0
        shareAvail = memShare + Math.max(0, shareLimit - usedShare)
      }
      if (shareAvail < 1) return denyShare()
    }
    const grantResponse = (grant: number) => {
      if (share) this.share(key, day, shareLimit, grant, true, 16)
      if (!blockMode) return accepted()
      return new Response(null, {
        status: 204,
        headers: {
          "x-tier": String(this.percent),
          "x-granted": String(grant),
          "x-until": String((day + 1) * DAY),
        },
      })
    }
    if (!source && this.httpCredits >= requested) {
      const grant = Math.min(requested, shareAvail)
      this.httpCredits -= grant
      return grantResponse(grant)
    }
    const row = this.sql
      .exec<{ calls: number; creates: number }>("SELECT calls,creates FROM quota WHERE day=?", day)
      .toArray()[0]
    if (!row) this.sql.exec("DELETE FROM quota")
    if (row && row.calls >= HTTP_CALLS && !this.httpCredits) return deny((day + 1) * DAY, true)
    // Keep administrative cleanup available up to the original global ceiling.
    const ceiling = control ? HTTP_CALLS : cap
    const used = row?.calls ?? 0
    const globalAvail = this.httpCredits + Math.max(0, ceiling - used)
    // A reduced funding tier's cap is spent for every source. Close it globally for a
    // minute so gateways cache the refusal; the tier may change sooner than the day.
    if (globalAvail < 1) return deny(Math.min((day + 1) * DAY, now + 60000), true)
    if (source) {
      if (row && row.creates >= 5 * this.percent) return deny((day + 1) * DAY)
      if (
        !this.sql
          .exec(
            "INSERT INTO sources (hash, hour, n) VALUES (?, ?, 1) ON CONFLICT(hash) DO UPDATE SET n=n+1 WHERE n<10 RETURNING n",
            source,
            hour,
          )
          .toArray().length
      )
        return deny((hour + 1) * HOUR)
      if (!row || row.creates % 32 === 0) this.sql.exec("DELETE FROM sources WHERE hour < ?", hour)
    }
    const grant = Math.min(requested, globalAvail, shareAvail)
    const needFromDb = Math.max(0, grant - this.httpCredits)
    const take = needFromDb > 0 ? (source || used >= cap ? 1 : Math.min(16, cap - used)) : 0
    if (take > 0 || source) {
      this.sql.exec(
        "INSERT INTO quota (day, calls, creates) VALUES (?, ?, ?) ON CONFLICT(day) DO UPDATE SET calls=calls+excluded.calls, creates=creates+excluded.creates",
        day,
        take,
        source ? 1 : 0,
      )
    }
    this.httpCredits += take - grant
    return grantResponse(grant)
  }
}
