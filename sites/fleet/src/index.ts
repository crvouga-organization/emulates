import { routeToFleet } from "@crvouga/emulates-fleet/cloudflare"
import { readBounded } from "./body.js"
import {
  adminRoute,
  browserHeaders,
  browserOnly,
  browserOrigins,
  browserTarget,
  labelPage,
} from "./browser.js"
import { authorize, issue, templates, verify } from "./capability.js"
import { services } from "./fleet.js"
import { control as negotiate } from "./negotiation.js"
import { billingStatus, publicSupport, report, sponsorLogin } from "./report.js"
import { relayAddresses, sourceKey, sourceOf } from "./source.js"
import { namespacePattern } from "./state.js"
import { tcpServices } from "./tcp.js"
import { admitTcp, forgetTcpDenials, type Objects, shardFor } from "./tcp-budget.js"
import { authentic } from "./webhook.js"

export { Budget } from "./budget.js"
export { Fleet } from "./fleet.js"

type Limiter = { limit(options: { key: string }): Promise<{ success: boolean }> }
type Env = {
  ASSETS: { fetch(request: Request): Promise<Response> }
  // Free per-location counters checked before any Durable Object is touched.
  SOURCE_LIMIT?: Limiter
  CREATE_LIMIT?: Limiter
  // Comma-separated relay egress addresses. Unset in production: resolved from DNS.
  RELAY_ADDRESSES?: string
  HOSTED_REVISION?: string
  TCP_ENABLED?: string
  BUDGET_VERIFIER?: string
  SPONSORS_LOGIN?: string
  SPONSORS_WEBHOOK_SECRET?: string
  FLEET_SIGNING_KEY?: string
  FLEET_ARCHIVE?: unknown
  FLEET_RETENTION_DAYS?: string
  FLEETS: Objects
  BUDGET: Objects
}
const hostname = "fleet.emulates.dev"
const origin = `https://${hostname}`
const allNames = Object.keys(services)
/** Emulators on the API host. Sign-in and GitHub answer only on a fleet's browser origins. */
const names = allNames.filter((name) => !browserOnly.has(name))
const namespace = "x-emulates-namespace"
const idPattern = /^[0-9a-f]{32}(?:[0-9a-f]{32})?$/
let pendingTier: Promise<number> | undefined
let tierUntil = 0,
  tier = 100
let healthyUntil = 0
let unhealthyUntil = 0
let pendingHealth: Promise<boolean> | undefined

type WindowCount = { until: number; count: number }
const sources = new Map<string, WindowCount>()
const tcpMissSources = new Map<string, WindowCount>()
const tcpMissGlobal = new Map<string, WindowCount>()
const httpMissSources = new Map<string, WindowCount>()

function equalText(a: string, b: string) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

function countWithin(map: Map<string, WindowCount>, key: string, limit: number, windowMs = 60_000) {
  const now = Date.now()
  let slot = map.get(key)
  if (!slot || slot.until <= now) {
    if (map.size >= 4096) map.delete(map.keys().next().value ?? "")
    slot = { until: now + windowMs, count: 0 }
    map.set(key, slot)
  }
  return ++slot.count <= limit
}

async function pressure(env: Env) {
  if (Date.now() < tierUntil) return tier
  if (!pendingTier) {
    pendingTier = env.BUDGET.getByName("global")
      .fetch(new Request(`${origin}/tier`))
      .then((result) => {
        const next = Number(result.headers.get("x-tier"))
        if (!result.ok || ![0, 10, 25, 50, 100].includes(next)) throw Error("Missing budget")
        tier = next
        tierUntil = Date.now() + 60000
        return tier
      })
      .finally(() => {
        pendingTier = undefined
      })
  }
  return pendingTier
}

// A platform limiter failure must never take the service down. Durable Object
// quotas behind it still bound cost.
async function limited(limiter: Limiter | undefined, key: string) {
  if (!limiter) return false
  try {
    return !(await limiter.limit({ key })).success
  } catch {
    return false
  }
}
const slow = () => {
  const response = fail(429)
  response.headers.set("retry-after", "60")
  return response
}
// Isolate-local negative caches keep known-denied traffic away from every object.
const shareDenied = new Map<string, number>()
const fleetDenied = new Map<string, number>()
const tcpMisses = new Map<string, number>()
const httpMisses = new Map<string, number>()

type CreditSlot = { left: number; block: number; tier: string; until: number }
const httpCredits = new Map<string, CreditSlot>()

function remember(cache: Map<string, number>, key: string, until: number) {
  if (!(until > Date.now())) return
  if (cache.size >= 4096) cache.delete(cache.keys().next().value ?? "")
  cache.set(key, until)
}
function hasActive(cache: Map<string, number>, key: string) {
  const until = cache.get(key)
  if (until === undefined) return false
  if (Date.now() >= until) {
    cache.delete(key)
    return false
  }
  return true
}

function takeMiss(map: Map<string, WindowCount>, key: string, limit: number, windowMs = 60_000) {
  const now = Date.now()
  let slot = map.get(key)
  if (!slot || slot.until <= now) {
    if (map.size >= 4096) map.delete(map.keys().next().value ?? "")
    slot = { until: now + windowMs, count: 0 }
    map.set(key, slot)
  }
  if (slot.count >= limit) return
  slot.count++
  return slot.until
}
function giveMiss(map: Map<string, WindowCount>, key: string, until: number) {
  const slot = map.get(key)
  if (!slot || slot.until !== until || slot.count <= 0) return
  slot.count--
}

// One reservation per unknown id, shared by in-flight callers. A live fleet releases
// it; a confirmed miss keeps it. Guesses of different ids cannot pass the cap together.
type Probe = { holds: number; token: boolean; source: string; until: number }
const httpProbes = new Map<string, Probe>()
const httpHits = new Map<string, number>()
type TcpProbe = {
  holds: number
  source: string | undefined
  sourceUntil: number | undefined
  globalUntil: number
  spent: boolean
}
const tcpProbes = new Map<string, TcpProbe>()
const tcpHits = new Map<string, number>()

function beginHttp(id: string, source: string): "cached" | "throttled" | "open" {
  if (hasActive(httpMisses, id)) return "cached"
  if (hasActive(httpHits, id)) return "open"
  const existing = httpProbes.get(id)
  if (existing) {
    existing.holds++
    return "open"
  }
  const until = takeMiss(httpMissSources, source, 16)
  if (until === undefined) return "throttled"
  httpProbes.set(id, { holds: 1, token: true, source, until })
  return "open"
}
function finishHttp(id: string, outcome: "miss" | "live" | "unknown", ttl: number) {
  const now = Date.now()
  const probe = httpProbes.get(id)
  const rememberLive = () => {
    if (!hasActive(httpMisses, id)) remember(httpHits, id, now + ttl)
  }
  if (!probe) {
    if (outcome === "miss") {
      httpHits.delete(id)
      remember(httpMisses, id, now + ttl)
    } else if (outcome === "live") rememberLive()
    return
  }
  probe.holds--
  if (outcome === "miss") {
    httpHits.delete(id)
    remember(httpMisses, id, now + ttl)
    // A confirmed miss keeps the token. A sibling 5xx must not refund it.
    probe.token = false
    if (probe.holds <= 0) httpProbes.delete(id)
    return
  }
  if (probe.token) {
    giveMiss(httpMissSources, probe.source, probe.until)
    probe.token = false
  }
  if (outcome === "live") rememberLive()
  if (probe.holds <= 0) httpProbes.delete(id)
}
function cancelHttp(id: string) {
  const probe = httpProbes.get(id)
  if (!probe) return
  probe.holds--
  if (probe.holds > 0) return
  if (probe.token) giveMiss(httpMissSources, probe.source, probe.until)
  httpProbes.delete(id)
}
function releaseTcp(probe: TcpProbe) {
  if (!probe.spent) return
  probe.spent = false
  giveMiss(tcpMissGlobal, "*", probe.globalUntil)
  if (probe.source !== undefined && probe.sourceUntil !== undefined)
    giveMiss(tcpMissSources, probe.source, probe.sourceUntil)
}
function beginTcp(id: string, source: string | undefined): "cached" | "throttled" | "open" {
  if (hasActive(tcpMisses, id)) return "cached"
  if (hasActive(tcpHits, id)) return "open"
  const existing = tcpProbes.get(id)
  if (existing) {
    existing.holds++
    return "open"
  }
  const sourceUntil = source ? takeMiss(tcpMissSources, source, 8) : undefined
  if (source && sourceUntil === undefined) return "throttled"
  const globalUntil = takeMiss(tcpMissGlobal, "*", 64)
  if (globalUntil === undefined) {
    if (source && sourceUntil !== undefined) giveMiss(tcpMissSources, source, sourceUntil)
    return "throttled"
  }
  tcpProbes.set(id, { holds: 1, source, sourceUntil, globalUntil, spent: true })
  return "open"
}
function finishTcp(id: string, outcome: "miss" | "live" | "unknown") {
  const now = Date.now()
  const probe = tcpProbes.get(id)
  if (!probe) {
    if (outcome === "miss") {
      tcpHits.delete(id)
      remember(tcpMisses, id, now + 300_000)
    } else if (outcome === "live") remember(tcpHits, id, now + 300_000)
    return
  }
  probe.holds--
  if (outcome === "miss") {
    tcpHits.delete(id)
    remember(tcpMisses, id, now + 300_000)
    // A confirmed miss keeps both tokens. A sibling 5xx must not refund them.
    probe.spent = false
    if (probe.holds <= 0) tcpProbes.delete(id)
    return
  }
  releaseTcp(probe)
  if (outcome === "live" && !hasActive(tcpMisses, id)) remember(tcpHits, id, now + 300_000)
  if (probe.holds <= 0) tcpProbes.delete(id)
}
function cancelTcp(id: string) {
  const probe = tcpProbes.get(id)
  if (!probe) return
  probe.holds--
  if (probe.holds > 0) return
  releaseTcp(probe)
  tcpProbes.delete(id)
}

function cachedDenial(cache: Map<string, number>, key: string) {
  const until = cache.get(key)
  if (until === undefined) return
  const now = Date.now()
  if (now >= until) {
    cache.delete(key)
    return
  }
  const response = fail(429)
  response.headers.set("retry-after", String(Math.ceil((until - now) / 1000)))
  return response
}
const today = () => Math.floor(Date.now() / 86400000)
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
const token = () => hex(crypto.getRandomValues(new Uint8Array(16)))
const fail = (status: number) => Response.json({ error: "Request rejected" }, { status })
let closedUntil = 0
let cachedReport: { until: number; body: Promise<string> } | undefined

// Share one aggregate read across a burst. Keep only text across requests,
// never response bodies or object handles tied to a Worker request context.
async function publicReport(env: Env) {
  const result = await env.BUDGET.getByName("global").fetch(new Request(`${origin}/report`))
  if (!result.ok) throw Error("Budget unavailable")
  const snapshot = (await result.json()) as Parameters<typeof publicSupport>[0]
  const login =
    env.SPONSORS_LOGIN && sponsorLogin(env.SPONSORS_LOGIN) ? env.SPONSORS_LOGIN : undefined
  return JSON.stringify({
    ...snapshot,
    support: publicSupport(snapshot, login),
    login,
    retentionDays:
      env.FLEET_SIGNING_KEY && env.FLEET_ARCHIVE
        ? env.FLEET_RETENTION_DAYS === "forever"
          ? 0
          : env.FLEET_RETENTION_DAYS === "45"
            ? 45
            : 7
        : 7,
  })
}

// Never let a refusal without a global deadline reopen a known closure early.
function close(decision: Response) {
  const until = Number(decision.headers.get("closed-until"))
  if (until > closedUntil) closedUntil = until
}

async function admit(env: Env, share: string, source?: string, control = false) {
  const now = Date.now()
  // Owner controls keep headroom past a closed vendor pool; their share cache bounds them.
  if (!control && now < closedUntil) {
    const response = fail(429)
    response.headers.set("retry-after", String(Math.ceil((closedUntil - now) / 1000)))
    return response
  }
  // Owner controls have their own headroom, so a spent vendor share never blocks them.
  const cacheKey = control ? `control/${share}` : share
  const known = cachedDenial(shareDenied, cacheKey)
  if (known) return known
  if (!source && !control) {
    const day = today()
    const slotKey = `${day}/${share}`
    const slot = httpCredits.get(slotKey)
    if (slot && slot.left > 0 && now < slot.until) {
      slot.left--
      return new Response(null, { status: 204, headers: { "x-tier": slot.tier } })
    }
    const nextBlock = slot && now < slot.until ? Math.min(16, slot.block * 2) : 1
    const decision = await env.BUDGET.getByName("global").fetch(
      new Request(`${origin}/block/${nextBlock}`, { headers: { share } }),
    )
    if (decision.ok) {
      const granted = Math.max(1, Number(decision.headers.get("x-granted") || 1))
      const tierHeader = decision.headers.get("x-tier") ?? "0"
      const dayEnd = Number(decision.headers.get("x-until") || (day + 1) * 86_400_000)
      if (httpCredits.size >= 4096) httpCredits.delete(httpCredits.keys().next().value ?? "")
      httpCredits.set(slotKey, {
        left: granted - 1,
        block: nextBlock,
        tier: tierHeader,
        until: Math.min(dayEnd, now + 60_000),
      })
      return decision
    }
    httpCredits.delete(slotKey)
    close(decision)
    remember(shareDenied, cacheKey, Number(decision.headers.get("share-until")))
    return decision
  }
  const headers = new Headers({ share })
  if (source) {
    const hour = Math.floor(Date.now() / 3600000)
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${hour}/${source}`),
    )
    headers.set("source", hex(new Uint8Array(digest)))
  }
  const decision = await env.BUDGET.getByName("global").fetch(
    new Request(origin + (control ? "/control" : "/"), { headers }),
  )
  if (decision.ok) return decision
  if (!control) close(decision)
  remember(shareDenied, cacheKey, Number(decision.headers.get("share-until")))
  return decision
}

async function readBody(request: Request) {
  if (!request.body) return null
  const limit = 256 * 1024
  if (Number(request.headers.get("content-length")) > limit) return false
  const data = await readBounded(request.body, limit, 10_000)
  return data === "oversize" ? false : data
}

async function gateway(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const { method } = request
  const input = request.headers
  if (url.pathname === "/v1/sponsors") {
    const source = sourceOf(input.get("cf-connecting-ip"))
    if (await limited(env.SOURCE_LIMIT, source)) return slow()
    if (
      method !== "POST" ||
      url.protocol !== "https:" ||
      input.has("origin") ||
      !env.SPONSORS_LOGIN ||
      !env.SPONSORS_WEBHOOK_SECRET ||
      !(await authentic(request, env.SPONSORS_LOGIN, env.SPONSORS_WEBHOOK_SECRET))
    )
      return fail(403)
    const result = await env.BUDGET.getByName("global").fetch(
      new Request(`${origin}/invalidate`, { method: "POST" }),
    )
    cachedReport = undefined
    return result
  }
  if (url.pathname === "/v1/transparency" && method === "GET" && url.protocol === "https:") {
    if (await limited(env.SOURCE_LIMIT, sourceOf(input.get("cf-connecting-ip")))) return slow()
    if (!cachedReport || Date.now() >= cachedReport.until)
      cachedReport = { until: Date.now() + 60000, body: publicReport(env) }
    const current = cachedReport
    try {
      return new Response(await current.body, { headers: { "content-type": "application/json" } })
    } catch {
      // Remember a failure briefly too, so an outage never sends every request to the object.
      if (cachedReport === current && current.until > Date.now() + 10_000)
        current.until = Date.now() + 10_000
      return fail(503)
    }
  }
  if (url.pathname === "/v1/allowance") {
    const source = sourceOf(input.get("cf-connecting-ip"))
    if (await limited(env.SOURCE_LIMIT, source)) return slow()
    const value = input.get("x-allowance")
    const credential = input.get("authorization")?.match(/^Bearer ([0-9a-f]{64})$/)?.[1]
    if (
      method !== "POST" ||
      url.protocol !== "https:" ||
      input.has("origin") ||
      !env.BUDGET_VERIFIER ||
      !credential ||
      !value ||
      !["0", "10", "25", "50", "100", "unavailable", "clear"].includes(value)
    )
      return fail(403)
    const verifier = hex(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(credential))),
    )
    if (!equalText(verifier, env.BUDGET_VERIFIER)) return fail(403)
    let body: string
    let shardBody: string | undefined
    // A usage cap is a desired level, not a measurement, so it has no freshness window.
    // Spend reports still carry at most 24 public sponsor logins.
    let route = `/allowance/${value}`
    if (!request.body) return fail(400)
    try {
      const raw = await readBounded(request.body, 8192, 3000)
      if (typeof raw === "string") return fail(400)
      const data = JSON.parse(await raw.text()) as Record<string, unknown>
      const usageOnly = !!data && Object.keys(data).length === 1 && Object.hasOwn(data, "usage")
      if (usageOnly) {
        if (value === "clear") {
          if (data.usage !== null) return fail(400)
        } else if (data.usage !== Number(value)) return fail(400)
        body = JSON.stringify({ usage: data.usage })
        route = value === "clear" ? "/usage/clear" : `/usage/${value}`
      } else if (value === "clear") return fail(400)
      else if (value === "unavailable") body = JSON.stringify(billingStatus(data))
      else {
        const snapshot = report(data)
        if (String(snapshot.percent) !== value) return fail(400)
        body = JSON.stringify(snapshot)
        // Only the global budget serves the public wall. Keep donor data off quota shards.
        if (snapshot.support) shardBody = JSON.stringify({ ...snapshot, support: undefined })
      }
    } catch {
      return fail(400)
    }
    const targets =
      value === "unavailable" ? ["global"] : ["global", ...Array.from("0123456789abcdef", shardFor)]
    await Promise.all(
      targets.map(async (name) => {
        const response = await env.BUDGET.getByName(name).fetch(
          new Request(`${origin}${route}`, {
            method: "POST",
            body: name === "global" ? body : (shardBody ?? body),
          }),
        )
        if (!response.ok) throw Error("Budget unavailable")
      }),
    )
    cachedReport = undefined
    tierUntil = 0
    httpCredits.clear()
    // A new allowance reopens what the old one closed. Other isolates hold a closure for at
    // most the minute it promised.
    closedUntil = 0
    shareDenied.clear()
    forgetTcpDenials()
    return new Response(null, { status: 204 })
  }
  if (url.pathname.startsWith("/v1/tcp/") && input.get("upgrade")?.toLowerCase() === "websocket") {
    if (method !== "GET" || url.protocol !== "https:" || input.has("origin")) return fail(403)
    if (env.TCP_ENABLED !== "1" && env.TCP_ENABLED !== "stage") return fail(404)
    const service = url.pathname.slice(8)
    const peer = input.get("cf-connecting-ip") ?? ""
    if (!(await relayAddresses(env.RELAY_ADDRESSES)).has(peer)) {
      const src = sourceOf(peer)
      if (await limited(env.SOURCE_LIMIT, src)) return slow()
      if (
        service !== "listeners" &&
        (env.CREATE_LIMIT ? await limited(env.CREATE_LIMIT, src) : !countWithin(sources, src, 60))
      )
        return slow()
    }
    return negotiate(service)
  }
  if (
    url.pathname.startsWith("/v1/") &&
    tcpServices.has(url.pathname.slice(4)) &&
    env.TCP_ENABLED === "1" &&
    input.get("upgrade")?.toLowerCase() === "websocket"
  ) {
    const key = input.get("x-emulates-fleet")
    if (
      method !== "GET" ||
      url.protocol !== "https:" ||
      input.has("origin") ||
      !key ||
      !/^[a-f0-9]{64}$/.test(key)
    )
      return fail(403)
    // The relay names the client it carries; anyone else is their own source.
    // An older relay that names nobody is bounded by its own per-address limits.
    const peer = input.get("cf-connecting-ip") ?? ""
    const relayed = (await relayAddresses(env.RELAY_ADDRESSES)).has(peer)
    const client = relayed ? input.get("x-emulates-client") : peer
    const source = client ? sourceOf(client) : undefined
    if (source && (await limited(env.SOURCE_LIMIT, source))) return slow()
    const share = source
      ? await sourceKey(env.FLEET_SIGNING_KEY, String(today()), source)
      : undefined
    const grant = await verify(env.FLEET_SIGNING_KEY, key, true)
    if (!grant && !relayed) return fail(404)
    // An unsigned key cannot be checked at the edge. Accept it only through the relay.
    // Reserve the miss before dialing, or a parallel burst wakes one object per guess.
    let tcpOpen = false
    if (!grant) {
      const gate = beginTcp(key, source)
      if (gate === "cached") return fail(404)
      if (gate === "throttled") return slow()
      tcpOpen = true
    }
    try {
      const target = grant
        ? "signed-" +
          hex(
            new Uint8Array(
              await crypto.subtle.digest("SHA-256", new TextEncoder().encode(grant.id)),
            ),
          )
        : key
      const shard = shardFor(grant ? target.slice(7) : key)
      const headers = new Headers({
        upgrade: "websocket",
        "x-emulates-service": url.pathname.slice(4),
        "x-emulates-shard": shard,
      })
      if (share) headers.set("x-emulates-source", share)
      // A signed key is authentic, so admit it here. An unsigned key is admitted by
      // its Fleet only after that fleet proves to exist.
      if (grant) {
        const decision = await admitTcp(env.BUDGET, shard, share)
        if (!decision.ok) return decision
        authorize(headers, grant)
        headers.set("x-emulates-admitted", "1")
        headers.set("x-emulates-tier", decision.headers.get("x-tier") ?? "0")
        const credit = decision.headers.get("x-tcp-credit")
        if (credit) headers.set("x-emulates-tcp-credit", credit)
      }
      const response = await env.FLEETS.getByName(target).fetch(
        new Request(origin + url.pathname, { headers }),
      )
      if (tcpOpen) {
        tcpOpen = false
        finishTcp(
          key,
          response.status === 404 ? "miss" : response.status >= 500 ? "unknown" : "live",
        )
      }
      return response
    } finally {
      if (tcpOpen) cancelTcp(key)
    }
  }
  if (url.protocol !== "https:" || input.has("upgrade") || input.has("content-encoding"))
    return fail(400)
  const browser = input.get("origin")
  if (browser && browser !== "https://emulates.dev") return fail(403)
  if (method === "OPTIONS") return new Response(null, { status: 204 })
  const source = sourceOf(input.get("cf-connecting-ip"))
  if (await limited(env.SOURCE_LIMIT, source)) return slow()
  if (method === "GET" && url.pathname === "/healthz") {
    if (!env.BUDGET || !env.FLEETS) return fail(503)
    if (Date.now() < healthyUntil) return Response.json({ ok: true })
    if (Date.now() < unhealthyUntil) return fail(503)
    pendingHealth ??= Promise.all([
      env.BUDGET.getByName("global").fetch(new Request(`${origin}/healthz`)),
      env.FLEETS.getByName("health").fetch(new Request(`${origin}/healthz`)),
    ])
      .then((probes) => {
        const ok = probes.every((r) => r.status === 204)
        if (ok) healthyUntil = Date.now() + 10_000
        // A short negative cache keeps a flood of probes off both objects during an outage.
        else unhealthyUntil = Date.now() + 2_000
        return ok
      })
      .catch(() => {
        unhealthyUntil = Date.now() + 2_000
        return false
      })
      .finally(() => {
        pendingHealth = undefined
      })
    return (await pendingHealth) ? Response.json({ ok: true }) : fail(503)
  }
  const create = method === "POST" && url.pathname === "/v1/fleets"
  const control = /^\/v1\/fleets\/([0-9a-f]{32}(?:[0-9a-f]{32})?)(?:\/(reset|status))?$/.exec(
    url.pathname,
  )
  const path = /^\/f\/([0-9a-f]{32}(?:[0-9a-f]{32})?)\/([a-z0-9-]+)(\/.*)?$/.exec(url.pathname)
  // Owner-only emulator administration: the captured inbox (what an app "sent" through Resend
  // or Twilio, never delivered), sign-in clients and accounts, and GitHub seeding.
  const adminPath =
    /^\/v1\/fleets\/([0-9a-f]{32}(?:[0-9a-f]{32})?)\/admin\/([a-z0-9-]+)\/([a-z]+)$/.exec(
      url.pathname,
    )
  const adminCall = adminPath && adminRoute(adminPath[2] as string, adminPath[3] as string)
  if (adminPath && !adminCall) return fail(404)
  if (adminCall && !adminCall.methods.includes(method)) return fail(405)
  const ephemeral = url.searchParams.get("ephemeral") === "1"
  if (create && env.FLEET_SIGNING_KEY) {
    if (request.body && Number(input.get("content-length") ?? 1) > 0) return fail(400)
    if (
      env.CREATE_LIMIT ? await limited(env.CREATE_LIMIT, source) : !countWithin(sources, source, 60)
    )
      return slow()
    const tier = await pressure(env)
    if (tier <= 10) return fail(429)
    const template = templates.indexOf(url.searchParams.get("template") ?? "empty")
    if (template < 0) return fail(400)
    const retentionMode: boolean | "forever" =
      !ephemeral && env.FLEET_ARCHIVE
        ? env.FLEET_RETENTION_DAYS === "forever"
          ? "forever"
          : env.FLEET_RETENTION_DAYS === "45"
        : false
    const grant = await issue(env.FLEET_SIGNING_KEY, tier <= 25, template, retentionMode)
    return created(env, grant.id, grant.admin, grant.database, grant.days)
  }
  if (create && url.searchParams.has("template")) return fail(400)
  const headers = new Headers(input)
  const ns = headers.get(namespace) ?? "default"
  if (!namespacePattern.test(ns)) return fail(400)
  for (const name of [...headers.keys()]) {
    if (
      name.startsWith("x-emulates-") ||
      ["cookie", "referer", "forwarded", "content-length", "origin"].includes(name)
    )
      headers.delete(name)
  }
  headers.set(namespace, ns)
  const id = create
    ? token()
    : (control?.[1] ?? adminPath?.[1] ?? path?.[1] ?? input.get("x-emulates-fleet"))
  if (!id || !idPattern.test(id)) return fail(404)
  const grant = id.length === 64 ? await verify(env.FLEET_SIGNING_KEY, id) : undefined
  if (id.length === 64 && !grant) return fail(404)
  if (!create && !control) {
    const known = cachedDenial(fleetDenied, id)
    if (known) return known
  }
  // Unsigned ids are unauthenticated. Hold a miss slot before reading the body or
  // touching admission, so parallel guesses cannot all pass a check that increments later.
  const probing = !create && !control && !grant
  if (probing) {
    const gate = beginHttp(id, source)
    if (gate === "cached") return fail(404)
    if (gate === "throttled") return slow()
  }
  let httpOpen = probing
  try {
    headers.set("x-emulates-key", id)
    let vendorPath: string
    let body: BodyInit | null = null
    let adminToken: string | undefined
    if (create || control) {
      if (request.body && Number(input.get("content-length") ?? 1) > 0) return fail(400)
      const op = create ? "create" : (control?.[2] ?? "delete")
      if (
        method !==
        (
          {
            create: "POST",
            delete: "DELETE",
            reset: "POST",
            status: "GET",
          } as Record<string, string>
        )[op]
      )
        return fail(405)
      vendorPath = `/__admin/${op}`
      body = null
      if (create) {
        adminToken = token() + token()
        body = JSON.stringify({ adminToken })
        headers.set("content-type", "application/json")
      }
    } else if (adminCall) {
      if (method === "GET") {
        if (request.body && Number(input.get("content-length") ?? 1) > 0) return fail(400)
      } else {
        const content = await readBody(request)
        if (content === "timeout") return fail(408)
        if (content === false) return fail(413)
        body = content
      }
      headers.set("x-emulates-service", adminCall.service)
      // Set only here, after every client x-emulates-* header was stripped above.
      headers.set("x-emulates-admin", "1")
      vendorPath = adminCall.path
    } else {
      const service = path?.[2] ?? input.get("x-emulates-service")
      if (!service || !names.includes(service)) return fail(404)
      headers.set("x-emulates-service", service)
      vendorPath = path ? (path[3] ?? "/") : url.pathname
      if (/^\/[/%_]/.test(vendorPath) || /%(?:2f|5c|25)/i.test(vendorPath)) return fail(403)
      const content = await readBody(request)
      if (content === "timeout") return fail(408)
      if (content === false) return fail(413)
      body = content
    }
    // One key per source and UTC day, shared by every pool that source spends.
    const share = await sourceKey(env.FLEET_SIGNING_KEY, String(today()), source)
    const decision = await admit(
      env,
      share,
      create ? (input.get("cf-connecting-ip") ?? "unknown") : undefined,
      !!control && vendorPath !== "/__admin/reset",
    )
    if (!decision.ok) return decision
    const route = await routeToFleet(
      new Request(origin + vendorPath + (create && ephemeral ? "?ephemeral=1" : url.search), {
        method,
        headers,
        body,
        redirect: "manual",
      }),
      { services: allNames, objectPer: "key" },
    )
    if (route instanceof Response) return route
    // The Fleet pays for its writes and storage from the same shard as its TCP sessions.
    route.request.headers.set("x-emulates-shard", shardFor(route.id))
    route.request.headers.set("x-emulates-source", share)
    if (grant) {
      authorize(route.request.headers, grant)
      route.request.headers.set("x-emulates-tier", decision.headers.get("x-tier") ?? "0")
    }
    const response = await env.FLEETS.getByName(grant ? `signed-${route.id}` : route.id).fetch(
      route.request,
    )
    // A fleet over its own minute or daily limit says until when. Stop spending
    // shared admission on it until then.
    if (response.headers.get("x-emulates-limit") === "fleet" && !create && !control)
      remember(
        fleetDenied,
        id,
        Date.now() + 1000 * Number(response.headers.get("retry-after") || Number.NaN),
      )
    if (httpOpen) {
      httpOpen = false
      const missing = response.status === 404 && response.headers.get("x-emulates-missing") === "1"
      finishHttp(id, missing ? "miss" : response.status >= 500 ? "unknown" : "live", 60_000)
    }
    if (!adminToken || !response.ok) return response
    httpMisses.delete(id)
    httpHits.delete(id)
    await response.body?.cancel()
    return created(
      env,
      id,
      adminToken,
      route.id,
      !ephemeral && env.FLEET_ARCHIVE && env.FLEET_RETENTION_DAYS === "forever" ? 0 : 7,
    )
  } finally {
    if (httpOpen) cancelHttp(id)
  }
}

async function created(
  env: Env,
  id: string,
  adminToken: string,
  password: string,
  retentionDays: number,
) {
  const urls = Object.fromEntries(names.map((name) => [name, `${origin}/f/${id}/${name}`]))
  const tcpUrls =
    env.TCP_ENABLED === "1"
      ? Object.fromEntries([...tcpServices].map(([name, service]) => [name, service.url(password)]))
      : undefined
  // Each sign-in provider, and GitHub, answers on an origin of its own for this fleet.
  const origins = await browserOrigins(id)
  return Response.json(
    { id, adminToken, retentionDays, urls, origins, tcpUrls, databaseUrl: tcpUrls?.postgres },
    { status: 201 },
  )
}

/**
 * A fleet's browser origin: pages, redirects and cookies for one emulator, and nothing else.
 * No admin, no namespaces, no other emulators. The fleet must already exist.
 */
// An origin holds the fleet's hash, not its signed URL, so it cannot start a fleet. A new signed
// fleet starts on its first call on the API host, which also keeps creation free of writes.
const inactive = () =>
  Response.json(
    {
      error:
        "Fleet not found: it expired, or nothing has used it yet. Make one call with its URLs or admin token on fleet.emulates.dev, then retry.",
    },
    { status: 404 },
  )

async function browser(
  request: Request,
  env: Env,
  target: NonNullable<ReturnType<typeof browserTarget>>,
): Promise<Response> {
  const url = new URL(request.url)
  const { method } = request
  const input = request.headers
  if (url.protocol !== "https:" || input.has("upgrade") || input.has("content-encoding"))
    return fail(400)
  if (!["GET", "HEAD", "POST", "OPTIONS"].includes(method)) return fail(405)
  if (/^\/[/%_]/.test(url.pathname) || /%(?:2f|5c|25)/i.test(url.pathname)) return fail(404)
  const source = sourceOf(input.get("cf-connecting-ip"))
  if (await limited(env.SOURCE_LIMIT, source)) return slow()
  const known = cachedDenial(fleetDenied, target.object)
  if (known) return known
  const gate = beginHttp(target.object, source)
  if (gate === "cached") return inactive()
  if (gate === "throttled") return slow()
  let httpOpen = true
  try {
    const content = await readBody(request)
    if (content === "timeout") return fail(408)
    if (content === false) return fail(413)
    const share = await sourceKey(env.FLEET_SIGNING_KEY, String(today()), source)
    const decision = await admit(env, share)
    if (!decision.ok) return decision
    const headers = new Headers()
    for (const [name, value] of input)
      if (
        !name.startsWith("x-emulates-") &&
        !name.startsWith("cf-") &&
        !name.startsWith("x-forwarded-") &&
        !["referer", "forwarded", "content-length", "x-real-ip"].includes(name)
      )
        headers.set(name, value)
    headers.set("x-emulates-service", target.service)
    headers.set(namespace, "default")
    headers.set("x-emulates-shard", shardFor(target.hash))
    headers.set("x-emulates-source", share)
    const response = await env.FLEETS.getByName(target.object).fetch(
      new Request(url, {
        method,
        headers,
        body: method === "GET" || method === "HEAD" ? null : content,
        redirect: "manual",
      }),
    )
    if (response.headers.get("x-emulates-limit") === "fleet")
      remember(
        fleetDenied,
        target.object,
        Date.now() + 1000 * Number(response.headers.get("retry-after") || Number.NaN),
      )
    const missing = response.status === 404 && response.headers.get("x-emulates-missing") === "1"
    httpOpen = false
    // Ten seconds, so an origin answers soon after its fleet's first call on the API host.
    finishHttp(
      target.object,
      missing ? "miss" : response.status >= 500 ? "unknown" : "live",
      10_000,
    )
    if (missing) {
      await response.body?.cancel()
      return inactive()
    }
    return response
  } finally {
    if (httpOpen) cancelHttp(target.object)
  }
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url)
    if (url.hostname !== hostname) {
      const target = browserTarget(url.hostname)
      if (!target) {
        // The wildcard route brings every other subdomain here too: only the site answers.
        if (url.hostname.endsWith(".emulates.dev") && url.hostname !== "www.emulates.dev")
          return fail(404)
        return env.ASSETS.fetch(request)
      }
      const response = labelPage(await browser(request, env, target).catch(() => fail(503)))
      return new Response(request.method === "HEAD" ? null : response.body, {
        status: response.status,
        headers: browserHeaders(response),
      })
    }
    const response = await gateway(request, env).catch(() => fail(503))
    if (response.status === 101) return response
    // Never let an emulator serve active content or set cookies on the parent domain.
    const headers = new Headers({
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      "content-type": response.headers.get("content-type")?.startsWith("application/json")
        ? "application/json"
        : "text/plain",
      "access-control-allow-origin": "https://emulates.dev",
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS, PUT, PATCH",
      "access-control-allow-headers":
        "authorization, content-type, x-emulates-namespace, x-emulates-fleet, x-emulates-service",
    })
    if (url.pathname === "/v1/transparency" && response.ok)
      headers.set("cache-control", "public,max-age=60")
    if (url.pathname === "/healthz" && env.HOSTED_REVISION)
      headers.set("x-emulates-revision", env.HOSTED_REVISION)
    if (url.pathname === "/healthz" && env.TCP_ENABLED === "1") {
      headers.set("x-emulates-tcp", "enabled")
      for (const name of tcpServices.keys()) headers.set(`x-emulates-${name}`, "enabled")
    }
    for (const key of ["retry-after", "request-id", "stripe-version", "x-request-id"]) {
      const value = response.headers.get(key)
      if (value) headers.set(key, value)
    }
    // Object storage answers in headers: ETags for multipart uploads, ranges, metadata and the
    // stored content type. Anything a browser could run stays text/plain under the sandbox.
    if (
      response.status !== 101 &&
      (/^\/f\/[0-9a-f]{32}(?:[0-9a-f]{32})?\/s3(?:\/|$)/.test(url.pathname) ||
        (!url.pathname.startsWith("/v1/") &&
          !url.pathname.startsWith("/f/") &&
          request.headers.get("x-emulates-service") === "s3"))
    ) {
      for (const [key, value] of response.headers) {
        if (
          /^(?:etag|last-modified|content-range|accept-ranges|content-disposition|content-language|expires)$/.test(
            key,
          ) ||
          (key.startsWith("x-amz-") && key !== "x-amz-website-redirect-location")
        )
          headers.set(key, value)
      }
      const type = response.headers.get("content-type")?.toLowerCase() ?? ""
      if (type && !/html|xml|svg|javascript|ecmascript|wasm|multipart|pdf|xsl/.test(type))
        headers.set("content-type", type)
    }
    return new Response(response.body, { status: response.status, headers })
  },
}
