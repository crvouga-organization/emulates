import type { DurableObjectState } from "@cloudflare/workers-types"
import { createDurableFleet, durableObjectStorage } from "@crvouga/mockingbird-fleet/cloudflare"
import { services } from "./services.js"

export { services }

const DAY = 86_400_000
const LIFETIME = 2 * DAY
const MAX_STATE = 5_000_000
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

type Usage = {
  day: number
  daily: number
  minute: number
  calls: number
  writes: number
  namespaces: string[]
  sizes: Record<string, number>
}

const bytes = (usage: Usage) => Object.values(usage.sizes).reduce((a, b) => a + b, 0)

// Consume the emulator stream before committing its changes. A slow reader outside the
// object must never hold admission, a timer, or an in-progress snapshot open.
async function buffered(response: Response) {
  if (!response.body) return response
  const reader = response.body.getReader()
  const chunks: Uint8Array<ArrayBuffer>[] = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    if (size > MAX_RESPONSE) {
      await reader.cancel()
      return undefined
    }
    chunks.push(value.slice())
  }
  return new Response(new Blob(chunks), response)
}

// A single SQLite-backed object owns all services and namespaces. Each (namespace, service)
// has its own blob, so a write never serializes another partition and RESET is a cold delete.
// The inner runtime always sees 'default'. Only vendor credentials reach it.
function open(ctx: DurableObjectState, key: string, name: string, saved: boolean) {
  const blobs = durableObjectStorage(ctx.storage)
  let pending: Uint8Array | undefined
  const host = createDurableFleet(ctx, {
    idleMs: 0,
    answerMs: 3000,
    maxConnections: 0,
    fetch: Object.assign(async () => offline(), { preconnect: offline }),
    services: { [name]: services[name as keyof typeof services] },
    persistence: {
      manual: true,
      compression: "none",
      // Never log emulator exceptions, which can contain synthetic credentials or URLs.
      onError: () => {},
      storage: {
        list: () => (saved ? [name] : []),
        read: () => blobs.read(key),
        write(service, data) {
          if (service !== name) throw new Error("Unexpected control write")
          pending = data
        },
        delete() {
          throw new Error("Unexpected control deletion")
        },
      },
    },
  })
  return {
    name,
    dispose: () => host.fleet.dispose({ save: false }),
    async run(request: Request) {
      const instance = await host.fleet.run(name, (runtime) => runtime)
      const sqlite = instance.sqlite as { totalChanges?: number }
      const before = sqlite.totalChanges
      const response = await buffered(await host.fetch(request))
      // The public host never serves request logs.
      instance.journal.clear()
      if (!response || response.status >= 500) return { response, data: undefined }
      // GET may still mutate records (e.g. Stripe's billing clock). Skip capture only on
      // reads where the engine positively reports no change, including after hydration.
      if (request.method !== "GET" || before === undefined || before !== sqlite.totalChanges)
        await host.fleet.flush()
      const data = pending
      pending = undefined
      return { response, data }
    },
  }
}

export class Fleet {
  private readonly warm = new Map<string, ReturnType<typeof open>>()
  constructor(private readonly ctx: DurableObjectState) {}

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

  private async clear() {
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
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(namespace)) return problem(400, "Invalid namespace")
    const row = this.read()
    if (name === null && pathname === "/healthz") return new Response(null, { status: 204 })
    if (name === null && pathname === "/__admin/create" && request.method === "POST") {
      if (row) return problem(409, "Fleet already exists")
      const { adminToken } = (await request.json()) as { adminToken: string }
      const admin = await digest(adminToken)
      const usage: Usage = {
        day: 0,
        daily: 0,
        minute: 0,
        calls: 0,
        writes: 0,
        namespaces: [],
        sizes: {},
      }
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
    const usage = JSON.parse(row.usage) as Usage
    const save = () => sql.exec("UPDATE fleet SET usedAt=?, usage=?", now, JSON.stringify(usage))
    const blobs = durableObjectStorage(storage)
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
      if (pathname === "/__admin/status" && request.method === "GET")
        return Response.json({
          loaded: [...new Set([...this.warm.values()].map((entry) => entry.name))].sort(),
          writes: usage.writes,
          bytes: bytes(usage),
          namespaces: usage.namespaces.length,
          callsToday: usage.day === Math.floor(now / DAY) ? usage.daily : 0,
        })
      if (pathname !== "/__admin/reset" || request.method !== "POST")
        return problem(404, "Unknown control")
      const prefix = `${namespace}/`
      for (const key of this.warm.keys()) if (key.startsWith(prefix)) this.warm.delete(key)
      storage.transactionSync(() => {
        for (const key of Object.keys(usage.sizes)) {
          if (!key.startsWith(prefix)) continue
          blobs.delete(key)
          delete usage.sizes[key]
        }
        usage.namespaces = usage.namespaces.filter((n) => n !== namespace)
        save()
      })
      return ok()
    }
    if (
      !Object.hasOwn(services, name) ||
      pathname.startsWith("/_") ||
      request.headers.has("upgrade")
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
    if (usage.daily >= 2000 || usage.calls >= 120)
      return problem(429, "Fleet request limit reached")
    if (!usage.namespaces.includes(namespace)) {
      if (usage.namespaces.length >= 20) return problem(429, "Namespace limit reached")
      usage.namespaces.push(namespace)
    }
    usage.daily++
    usage.calls++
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
        await this.warm.get(oldest)?.dispose()
        this.warm.delete(oldest)
      }
      entry = open(this.ctx, key, name, usage.sizes[key] !== undefined)
    }
    let result: Awaited<ReturnType<typeof entry.run>>
    try {
      result = await entry.run(new Request(request, { headers }))
    } catch {
      save()
      return problem(502, "Emulator request failed")
    }
    const { data, response } = result
    if (!response || response.status >= 500) {
      save()
      return problem(
        response?.status ?? 502,
        response ? "Emulator request failed" : "Response exceeds 1 MiB",
      )
    }
    if (data) {
      if (bytes(usage) - (usage.sizes[key] ?? 0) + data.length > MAX_STATE) {
        save()
        return problem(507, "Fleet exceeds 5 MB. Reset a namespace to free space.")
      }
      usage.sizes[key] = data.length
      usage.writes++
    }
    storage.transactionSync(() => {
      if (data) blobs.write(key, data)
      save()
    })
    this.warm.set(key, entry)
    return response
  }
}
