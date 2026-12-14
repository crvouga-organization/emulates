import type { DurableObjectState } from "@cloudflare/workers-types"

import { EXTENDED, TCP_CALLS, TCP_SECONDS } from "./tcp-budget.js"

const HOUR = 3600000
const DAY = 24 * HOUR

// Global HTTP admission and 16 independent TCP shards.
// Synchronous SQLite keeps concurrent callers from spending the last slot twice.
export class Budget {
  private readonly sql
  private percent = 100
  // Persist reservations before issuing credits. Eviction can waste a partial
  // block but cannot grant the same credit twice. Never cache across UTC days.
  private httpDay = -1
  private httpCredits = 0
  private day = -1
  private archiveDay = -1
  private archiveCredits = { uploads: 0, activations: 0 }
  private credits = { calls: 0, seconds: 0 }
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
        "INSERT INTO tcp VALUES(1,?,?,?) ON CONFLICT(id) DO UPDATE SET day=excluded.day,calls=excluded.calls,seconds=excluded.seconds",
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

  constructor(ctx: DurableObjectState, env?: { FLEET_RETENTION_DAYS?: string }) {
    // With extended retention, leave 20% of included duration for HTTP,
    // admission, archiving, expiry and other non-session activity.
    this.seconds = env?.FLEET_RETENTION_DAYS === "45" ? EXTENDED.seconds : TCP_SECONDS
    this.sql = ctx.storage.sql
    this.sql.exec("CREATE TABLE IF NOT EXISTS allowance(id INTEGER PRIMARY KEY, percent INTEGER)")
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS public_report(id INTEGER PRIMARY KEY, updated INTEGER, data TEXT)",
    )
    this.percent =
      this.sql.exec<{ percent: number }>("SELECT percent FROM allowance WHERE id=1").toArray()[0]
        ?.percent ?? 100
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS tcp (id INTEGER PRIMARY KEY, day INTEGER, calls INTEGER, seconds INTEGER)",
    )
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS quota (day INTEGER PRIMARY KEY, calls INTEGER, creates INTEGER)",
    )
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS sources (hash TEXT PRIMARY KEY, hour INTEGER, n INTEGER)",
    )
  }

  async fetch(request: Request) {
    const path = new URL(request.url).pathname
    if (request.method === "POST" && path === "/allowance/unavailable") {
      const body = await request.text()
      // Row 1 remains the last good allowance. Row 2 records diagnostics only.
      this.sql.exec(
        "INSERT INTO public_report VALUES(2,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,data=excluded.data WHERE updated<=excluded.updated",
        JSON.parse(body).checked,
        body,
      )
      return new Response(null, { status: 204 })
    }
    if (request.method === "POST" && /^\/allowance\/(0|10|25|50|100)$/.test(path)) {
      const next = Number(path.slice(11))
      const body = await request.text()
      const updated = body ? JSON.parse(body).updated : Date.now()
      const saved = this.sql
        .exec(
          "INSERT INTO public_report VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET updated=excluded.updated,data=excluded.data WHERE updated<=excluded.updated RETURNING id",
          updated,
          body,
        )
        .toArray()
      if (!saved.length) return new Response(null, { status: 409 })
      if (next !== this.percent) {
        this.sql.exec("INSERT OR REPLACE INTO allowance VALUES(1,?)", next)
        this.percent = next
        this.httpCredits = 0
        this.archiveCredits = { uploads: 0, activations: 0 }
        this.credits = { calls: 0, seconds: 0 }
      }
      return new Response(null, { status: 204 })
    }
    if (path === "/tier")
      return new Response(null, { status: 204, headers: { "x-tier": String(this.percent) } })
    if (path === "/healthz") {
      this.sql.exec("SELECT 1 FROM quota LIMIT 1").toArray()
      return new Response(null, { status: 204 })
    }
    const now = Date.now()
    const day = Math.floor(now / DAY)
    if (path === "/invalidate") {
      this.sql.exec("CREATE TABLE IF NOT EXISTS dirty(id INTEGER PRIMARY KEY, at INTEGER)")
      this.sql.exec(
        "INSERT INTO dirty VALUES(1,?) ON CONFLICT(id) DO UPDATE SET at=excluded.at WHERE at<excluded.at-60000",
        now,
      )
      return new Response(null, { status: 202 })
    }
    if (path === "/report") {
      const dirty = this.sql.exec("SELECT name FROM sqlite_master WHERE name='dirty'").toArray()
        .length
        ? this.sql.exec<{ at: number }>("SELECT at FROM dirty").toArray()[0]?.at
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
      return Response.json({
        ...(row?.data ? JSON.parse(row.data) : {}),
        billing: outage ? JSON.parse(outage.data) : undefined,
        percent: this.percent,
        dirty,
        sampled: now,
        httpRemaining: Math.max(0, 300 * this.percent - used),
        httpLimit: 300 * this.percent,
        tcpSeconds: 16 * Math.floor((this.seconds * this.percent) / 100),
        tcpLimit: 16 * Math.floor((TCP_CALLS * this.percent) / 100),
      })
    }
    const hour = Math.floor(now / HOUR)
    if (path === "/archive" || path === "/activate") {
      const kind = path === "/archive" ? "uploads" : "activations"
      const limit = EXTENDED[kind]
      // 16 shards x 1800 grants x 31 days leaves 107,200 PUTs for
      // other account traffic. Persist blocks before issuing permits.
      if (this.percent <= 10) return new Response(null, { status: 429 })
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
            `INSERT INTO ${kind} VALUES(1,?,15) ON CONFLICT(id) DO UPDATE SET day=excluded.day,n=CASE WHEN day=excluded.day THEN n+15 ELSE 15 END WHERE day<>excluded.day OR n+15<=? RETURNING n`,
            day,
            Math.floor((limit * this.percent) / 100),
          )
          .toArray()
        if (!result.length) return new Response(null, { status: 429 })
        this.archiveCredits[kind] = 15
      }
      this.archiveCredits[kind]--
      return new Response(null, { status: 204 })
    }
    const source = request.headers.get("source")
    const accepted = () =>
      new Response(null, { status: 204, headers: { "x-tier": String(this.percent) } })
    const deny = (until: number, global = false) =>
      new Response(null, {
        status: 429,
        headers: {
          "retry-after": String(Math.ceil((until - now) / 1000)),
          ...(global ? { "closed-until": String(until) } : {}),
        },
      })
    if ((this.percent === 0 && path !== "/control") || (source && this.percent <= 10))
      return deny(now + 60000)
    if (
      path === "/tcp" ||
      path === "/seconds/1" ||
      path === "/seconds/5" ||
      path === "/seconds/15"
    ) {
      const ok =
        path === "/tcp"
          ? this.spend(day, "calls", 1)
          : this.spend(day, "seconds", Number(path.slice(9)))
      return ok ? accepted() : deny(Math.min((day + 1) * DAY, now + 60000), true)
    }
    // Reserve before serving. Lose at most 15 HTTP calls on eviction.
    // Creation and source checks always go through SQLite.
    if (this.httpDay !== day) {
      this.httpDay = day
      this.httpCredits = 0
    }
    if (!source && this.httpCredits) {
      this.httpCredits--
      return accepted()
    }
    const row = this.sql
      .exec<{ calls: number; creates: number }>("SELECT calls,creates FROM quota WHERE day=?", day)
      .toArray()[0]
    if (!row) this.sql.exec("DELETE FROM quota")
    if (row && row.calls >= 30000 && !this.httpCredits) return deny((day + 1) * DAY, true)
    // Keep administrative cleanup available up to the original global ceiling.
    const cap = 300 * this.percent
    if (path !== "/control" && row && row.calls >= cap)
      return deny(Math.min((day + 1) * DAY, now + 60000))
    if (source) {
      if (row && row.creates >= 5 * this.percent) return deny((day + 1) * DAY)
      if (
        !this.sql
          .exec(
            "INSERT INTO sources VALUES(?,?,1) ON CONFLICT(hash) DO UPDATE SET n=n+1 WHERE n<10 RETURNING n",
            source,
            hour,
          )
          .toArray().length
      )
        return deny((hour + 1) * HOUR)
      if (!row || row.creates % 32 === 0) this.sql.exec("DELETE FROM sources WHERE hour < ?", hour)
    }
    const used = row?.calls ?? 0
    const take = this.httpCredits ? 0 : source || used >= cap ? 1 : Math.min(16, cap - used)
    this.sql.exec(
      "INSERT INTO quota VALUES(?,?,?) ON CONFLICT(day) DO UPDATE SET calls=calls+excluded.calls, creates=creates+excluded.creates",
      day,
      take,
      source ? 1 : 0,
    )
    this.httpCredits += take - 1
    return accepted()
  }
}
