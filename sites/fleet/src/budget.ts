import type { DurableObjectState } from "@cloudflare/workers-types"

const HOUR = 3600000
const DAY = 24 * HOUR

// One global admission decision before *any* client-selected object lookup.
// Synchronous SQLite keeps concurrent callers from spending the last slot twice.
export class Budget {
  private readonly sql
  constructor(ctx: DurableObjectState) {
    this.sql = ctx.storage.sql
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS quota (day INTEGER PRIMARY KEY, calls INTEGER, creates INTEGER)",
    )
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS sources (hash TEXT PRIMARY KEY, hour INTEGER, n INTEGER)",
    )
  }

  fetch(request: Request) {
    if (new URL(request.url).pathname === "/healthz") {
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
    const row = this.sql
      .exec<{ calls: number; creates: number }>("SELECT calls,creates FROM quota WHERE day=?", day)
      .toArray()[0]
    if (!row) this.sql.exec("DELETE FROM quota")
    if (row && row.calls >= 30000) return deny((day + 1) * DAY, true)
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
    this.sql.exec(
      "INSERT INTO quota VALUES(?,1,?) ON CONFLICT(day) DO UPDATE SET calls=calls+1, creates=creates+excluded.creates",
      day,
      source ? 1 : 0,
    )
    return new Response(null, { status: 204 })
  }
}
