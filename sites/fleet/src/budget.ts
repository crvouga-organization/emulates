import type { DurableObjectState } from "@cloudflare/workers-types"

import { TCP_CALLS, TCP_SECONDS } from "./tcp-budget.js"

const HOUR = 3600000
const DAY = 24 * HOUR

// Global HTTP admission and 16 independent TCP shards.
// Synchronous SQLite keeps concurrent callers from spending the last slot twice.
export class Budget {
  private readonly sql
  // Persist reservations before issuing credits. Eviction can waste a partial
  // block but cannot grant the same credit twice. Never cache across UTC days.
  private httpDay = -1
  private httpCredits = 0
  private day = -1
  private credits = { calls: 0, seconds: 0 }
  private spend(day: number, kind: "calls" | "seconds", count: number) {
    if (day !== this.day) {
      this.day = day
      this.credits = { calls: 0, seconds: 0 }
    }
    if (this.credits[kind] < count) {
      const limit = kind === "calls" ? TCP_CALLS : TCP_SECONDS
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

  constructor(ctx: DurableObjectState) {
    this.sql = ctx.storage.sql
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

  fetch(request: Request) {
    const path = new URL(request.url).pathname
    if (path === "/healthz") {
      this.sql.exec("SELECT 1 FROM quota LIMIT 1").toArray()
      return new Response(null, { status: 204 })
    }
    const now = Date.now()
    const day = Math.floor(now / DAY)
    const hour = Math.floor(now / HOUR)
    const source = request.headers.get("source")
    const deny = (until: number, global = false) =>
      new Response(null, {
        status: 429,
        headers: {
          "retry-after": String(Math.ceil((until - now) / 1000)),
          ...(global ? { "closed-until": String(until) } : {}),
        },
      })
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
      return ok ? new Response(null, { status: 204 }) : deny((day + 1) * DAY, true)
    }
    // Reserve before serving. Lose at most 15 HTTP calls on eviction.
    // Creation and source checks always go through SQLite.
    if (this.httpDay !== day) {
      this.httpDay = day
      this.httpCredits = 0
    }
    if (!source && this.httpCredits) {
      this.httpCredits--
      return new Response(null, { status: 204 })
    }
    const row = this.sql
      .exec<{ calls: number; creates: number }>("SELECT calls,creates FROM quota WHERE day=?", day)
      .toArray()[0]
    if (!row) this.sql.exec("DELETE FROM quota")
    if (row && row.calls >= 30000 && !this.httpCredits) return deny((day + 1) * DAY, true)
    if (source) {
      if (row && row.creates >= 500) return deny((day + 1) * DAY)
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
    const take = this.httpCredits ? 0 : Math.min(source ? 1 : 16, 30000 - (row?.calls ?? 0))
    this.sql.exec(
      "INSERT INTO quota VALUES(?,?,?) ON CONFLICT(day) DO UPDATE SET calls=calls+excluded.calls, creates=creates+excluded.creates",
      day,
      take,
      source ? 1 : 0,
    )
    this.httpCredits += take - 1
    return new Response(null, { status: 204 })
  }
}
