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
import {
  authorize,
  isFleetId,
  isSignedId,
  issuableTemplates,
  issue,
  signingKeys,
  templates,
  verify,
} from "./capability.js"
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
  FLEET_PREVIOUS_SIGNING_KEYS?: string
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
const responseService = new WeakMap<Response, string>()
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
type Probe = { holds: number; token: boolean; missed: boolean; source: string; until: number }
const httpProbes = new Map<string, Probe>()
const httpHits = new Map<string, number>()
type TcpProbe = {
  holds: number
  source: string | undefined
  sourceUntil: number | undefined
  globalUntil: number
  spent: boolean
  missed: boolean
}
const tcpProbes = new Map<string, TcpProbe>()
const tcpHits = new Map<string, number>()

type GateResult<T> = { status: "cached" | "throttled" } | { status: "open"; probe?: T }

function beginHttp(id: string, source: string): GateResult<Probe> {
  if (hasActive(httpMisses, id)) return { status: "cached" }
  if (hasActive(httpHits, id)) return { status: "open" }
  const existing = httpProbes.get(id)
  if (existing) {
    existing.holds++
    return { status: "open", probe: existing }
  }
  const until = takeMiss(httpMissSources, source, 16)
  if (until === undefined) return { status: "throttled" }
  const probe: Probe = { holds: 1, token: true, missed: false, source, until }
  httpProbes.set(id, probe)
  return { status: "open", probe }
}
function finishHttp(
  id: string,
  outcome: "miss" | "live" | "unknown",
  ttl: number,
  ownedProbe?: Probe,
) {
  const now = Date.now()
  const probe =
    ownedProbe !== undefined && httpProbes.get(id) === ownedProbe ? ownedProbe : undefined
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
    // A confirmed miss keeps the token. A sibling 5xx or 200 must not refund it.
    probe.missed = true
    probe.token = false
    if (probe.holds <= 0) httpProbes.delete(id)
    return
  }
  if (outcome === "live") {
    if (!probe.missed && !hasActive(httpMisses, id)) remember(httpHits, id, now + ttl)
    if (probe.holds <= 0 && !probe.missed && probe.token) {
      giveMiss(httpMissSources, probe.source, probe.until)
      probe.token = false
    }
  } else if (probe.holds <= 0 && !probe.missed && probe.token) {
    giveMiss(httpMissSources, probe.source, probe.until)
    probe.token = false
  }
  if (probe.holds <= 0) httpProbes.delete(id)
}
function cancelHttp(id: string, ownedProbe?: Probe) {
  if (ownedProbe === undefined || httpProbes.get(id) !== ownedProbe) return
  ownedProbe.holds--
  if (ownedProbe.holds > 0) return
  if (!ownedProbe.missed && ownedProbe.token) {
    giveMiss(httpMissSources, ownedProbe.source, ownedProbe.until)
    ownedProbe.token = false
  }
  httpProbes.delete(id)
}
function releaseTcp(probe: TcpProbe) {
  if (!probe.spent) return
  probe.spent = false
  giveMiss(tcpMissGlobal, "*", probe.globalUntil)
  if (probe.source !== undefined && probe.sourceUntil !== undefined)
    giveMiss(tcpMissSources, probe.source, probe.sourceUntil)
}
function beginTcp(id: string, source: string | undefined): GateResult<TcpProbe> {
  if (hasActive(tcpMisses, id)) return { status: "cached" }
  if (hasActive(tcpHits, id)) return { status: "open" }
  const existing = tcpProbes.get(id)
  if (existing) {
    existing.holds++
    return { status: "open", probe: existing }
  }
  const sourceUntil = source ? takeMiss(tcpMissSources, source, 8) : undefined
  if (source && sourceUntil === undefined) return { status: "throttled" }
  const globalUntil = takeMiss(tcpMissGlobal, "*", 64)
  if (globalUntil === undefined) {
    if (source && sourceUntil !== undefined) giveMiss(tcpMissSources, source, sourceUntil)
    return { status: "throttled" }
  }
  const probe: TcpProbe = { holds: 1, source, sourceUntil, globalUntil, spent: true, missed: false }
  tcpProbes.set(id, probe)
  return { status: "open", probe }
}
function finishTcp(id: string, outcome: "miss" | "live" | "unknown", ownedProbe?: TcpProbe) {
  const now = Date.now()
  const probe =
    ownedProbe !== undefined && tcpProbes.get(id) === ownedProbe ? ownedProbe : undefined
  if (!probe) {
    if (outcome === "miss") {
      tcpHits.delete(id)
      remember(tcpMisses, id, now + 300_000)
    } else if (outcome === "live" && !hasActive(tcpMisses, id)) remember(tcpHits, id, now + 300_000)
    return
  }
  probe.holds--
  if (outcome === "miss") {
    tcpHits.delete(id)
    remember(tcpMisses, id, now + 300_000)
    // A confirmed miss keeps both tokens. A sibling 5xx or 200 must not refund them.
    probe.missed = true
    probe.spent = false
    if (probe.holds <= 0) tcpProbes.delete(id)
    return
  }
  if (outcome === "live") {
    if (!probe.missed && !hasActive(tcpMisses, id)) remember(tcpHits, id, now + 300_000)
    if (probe.holds <= 0 && !probe.missed) releaseTcp(probe)
  } else if (probe.holds <= 0 && !probe.missed) {
    releaseTcp(probe)
  }
  if (probe.holds <= 0) tcpProbes.delete(id)
}
function cancelTcp(id: string, ownedProbe?: TcpProbe) {
  if (ownedProbe === undefined || tcpProbes.get(id) !== ownedProbe) return
  ownedProbe.holds--
  if (ownedProbe.holds > 0) return
  if (!ownedProbe.missed) releaseTcp(ownedProbe)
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
const fail = (status: number, error = "Request rejected", code?: string) =>
  Response.json({ error, ...(code ? { code } : {}) }, { status })
async function isEmptyOrEmptyObject(request: Request): Promise<boolean> {
  if (!request.body) return true
  const raw = await readBounded(request.body, 64, 3000)
  if (typeof raw === "string") return false
  const text = (await raw.text()).trim()
  return text === "" || text === "{}"
}
function parseCreateQuery(
  searchParams: URLSearchParams,
): { ok: true; ephemeral: boolean; templateName: string } | { ok: false } {
  const seen = new Set<string>()
  let ephemeral = false
  let templateName = "empty"
  for (const [key, value] of searchParams) {
    if (seen.has(key)) return { ok: false }
    seen.add(key)
    if (key === "ephemeral") {
      if (value === "1" || value === "true") ephemeral = true
      else if (value === "0" || value === "false") ephemeral = false
      else return { ok: false }
    } else if (key === "template") {
      templateName = value
    } else {
      return { ok: false }
    }
  }
  return { ok: true, ephemeral, templateName }
}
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

function isBlockedVendorPath(vendorPath: string, service?: string) {
  if (/^\/[/%]/.test(vendorPath)) return true
  const forms = [vendorPath]
  let current = vendorPath
  for (let i = 0; i < 2; i++) {
    try {
      const next = decodeURIComponent(current)
      if (next === current) break
      forms.push(next)
      current = next
    } catch {
      if (i === 0) return true
      break
    }
  }
  for (const form of forms) {
    if (/(?:^|\/)\.\.(?:\/|$)/.test(form)) return true
    if (/^\/__admin(?:\/|$)/i.test(form)) return true
    if (form.startsWith("/_")) {
      if (!(service === "airtable" && form.startsWith("/__airtable/attachments/"))) return true
    }
  }
  return false
}

async function readBody(request: Request) {
  if (!request.body) return null
  const limit = 256 * 1024
  if (Number(request.headers.get("content-length")) > limit) return false
  const data = await readBounded(request.body, limit, 10_000)
  return data === "oversize" ? false : data
}

async function readGzipBody(request: Request) {
  const compressed = await readBody(request)
  if (compressed === null || compressed === false || compressed === "timeout") return compressed
  try {
    const stream = compressed.stream().pipeThrough(new DecompressionStream("gzip"))
    const data = await readBounded(stream, 256 * 1024, 10_000)
    return data === "oversize" ? false : data
  } catch {
    return "invalid" as const
  }
}

async function gateway(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const { method } = request
  const input = request.headers
  const headerRoute =
    input.get("x-emulates-fleet") !== null &&
    input.get("x-emulates-service") !== null &&
    !url.pathname.startsWith("/f/") &&
    input.get("upgrade")?.toLowerCase() !== "websocket"
  if (!headerRoute && url.pathname === "/v1/sponsors") {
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
  if (
    !headerRoute &&
    url.pathname === "/v1/transparency" &&
    (method === "GET" || method === "HEAD") &&
    url.protocol === "https:"
  ) {
    if (await limited(env.SOURCE_LIMIT, sourceOf(input.get("cf-connecting-ip")))) return slow()
    if (!cachedReport || Date.now() >= cachedReport.until)
      cachedReport = { until: Date.now() + 60000, body: publicReport(env) }
    const current = cachedReport
    try {
      const body = await current.body
      return new Response(method === "HEAD" ? null : body, {
        headers: { "content-type": "application/json" },
      })
    } catch {
      // Remember a failure briefly too, so an outage never sends every request to the object.
      if (cachedReport === current && current.until > Date.now() + 10_000)
        current.until = Date.now() + 10_000
      return fail(503)
    }
  }
  if (!headerRoute && url.pathname === "/v1/allowance") {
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
    const keys = signingKeys(env.FLEET_SIGNING_KEY, env.FLEET_PREVIOUS_SIGNING_KEYS)
    const grant = await verify(keys, key, true)
    if (!grant && !relayed) return fail(404)
    // An unsigned key cannot be checked at the edge. Accept it only through the relay.
    // Reserve the miss before dialing, or a parallel burst wakes one object per guess.
    let tcpOpen = false
    let tcpProbe: TcpProbe | undefined
    if (!grant) {
      const gate = beginTcp(key, source)
      if (gate.status !== "open") return gate.status === "cached" ? fail(404) : slow()
      tcpOpen = true
      tcpProbe = gate.probe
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
          tcpProbe,
        )
      }
      return response
    } finally {
      if (tcpOpen) cancelTcp(key, tcpProbe)
    }
  }
  if (url.protocol !== "https:" || input.has("upgrade")) return fail(400)
  const browser = input.get("origin")
  if (browser && browser !== "https://emulates.dev")
    return fail(403, "Browser origins are not allowed on fleet.emulates.dev", "origin_forbidden")
  const source = sourceOf(input.get("cf-connecting-ip"))
  if (await limited(env.SOURCE_LIMIT, source)) return slow()
  if (method === "OPTIONS" && !headerRoute) return new Response(null, { status: 204 })
  if (!headerRoute && (method === "GET" || method === "HEAD") && url.pathname === "/healthz") {
    if (!env.BUDGET || !env.FLEETS) return fail(503)
    if (Date.now() < healthyUntil)
      return new Response(method === "HEAD" ? null : JSON.stringify({ ok: true }), {
        headers: { "content-type": "application/json" },
      })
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
    return (await pendingHealth)
      ? new Response(method === "HEAD" ? null : JSON.stringify({ ok: true }), {
          headers: { "content-type": "application/json" },
        })
      : fail(503)
  }
  if (!headerRoute && url.pathname === "/v1/fleets" && method !== "POST")
    return fail(405, "Method not allowed", "method_not_allowed")
  const create = !headerRoute && method === "POST" && url.pathname === "/v1/fleets"
  const control = headerRoute
    ? null
    : /^\/v1\/fleets\/([^/]+)(?:\/(reset|status))?$/.exec(url.pathname)
  const path = headerRoute ? null : /^\/f\/([^/]+)\/([a-z0-9-]+)(\/.*)?$/.exec(url.pathname)
  // Owner-only emulator administration: the captured inbox, sign-in clients and accounts,
  // Turnstile token issuance, Stripe checkout completion, and GitHub seeding.
  const adminPath = headerRoute
    ? null
    : /^\/v1\/fleets\/([^/]+)\/admin\/([a-z0-9-]+)\/([A-Za-z0-9._/-]+)$/.exec(url.pathname)
  if (adminPath && (adminPath[3] as string).split("/").includes(".."))
    return fail(403, "Invalid admin path", "invalid_path")
  const adminCall = adminPath && adminRoute(adminPath[2] as string, adminPath[3] as string)
  let ephemeral = false
  let templateName = "empty"
  if (create) {
    if (input.has("content-encoding"))
      return fail(400, "Content encoding is not allowed", "invalid_encoding")
    const parsedQuery = parseCreateQuery(url.searchParams)
    if (!parsedQuery.ok) return fail(400, "Unexpected or invalid query parameter", "invalid_query")
    ephemeral = parsedQuery.ephemeral
    templateName = parsedQuery.templateName
    if (!issuableTemplates.includes(templateName))
      return fail(400, "Unknown template", "invalid_template")
    if (!(await isEmptyOrEmptyObject(request)))
      return fail(400, "Request body must be empty", "invalid_body")
  }
  if (create && env.FLEET_SIGNING_KEY) {
    if (
      env.CREATE_LIMIT ? await limited(env.CREATE_LIMIT, source) : !countWithin(sources, source, 60)
    )
      return slow()
    const tier = await pressure(env)
    if (tier <= 10) {
      const response = fail(429, "New fleet creation is temporarily paused", "creation_paused")
      response.headers.set(
        "retry-after",
        String(Math.max(1, Math.ceil(((today() + 1) * 86_400_000 - Date.now()) / 1000))),
      )
      return response
    }
    const template = templates.indexOf(templateName)
    if (template < 0) return fail(400, "Unknown template", "invalid_template")
    const retentionMode: boolean | "forever" =
      !ephemeral && env.FLEET_ARCHIVE
        ? env.FLEET_RETENTION_DAYS === "forever"
          ? "forever"
          : env.FLEET_RETENTION_DAYS === "45"
        : false
    const grant = await issue(env.FLEET_SIGNING_KEY, tier <= 25, template, retentionMode)
    return created(env, grant.id, grant.admin, grant.database, grant.days)
  }
  if (create && templateName !== "empty") return fail(400, "Unknown template", "invalid_template")
  if (control && url.search) return fail(400, "Unexpected query parameter", "unexpected_query")
  const headers = new Headers(input)
  const ns = headers.get(namespace) ?? "default"
  if (!namespacePattern.test(ns)) return fail(400, "Invalid namespace", "invalid_namespace")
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
  if (!id || !isFleetId(id)) return fail(404, "Fleet not found", "fleet_not_found")
  const keys = signingKeys(env.FLEET_SIGNING_KEY, env.FLEET_PREVIOUS_SIGNING_KEYS)
  const signed = isSignedId(id)
  const grant = signed ? await verify(keys, id) : undefined
  if (signed && !grant) return fail(404, "Fleet not found", "fleet_not_found")
  if (adminPath && !adminCall) return fail(404, "Unknown admin operation", "unknown_admin_route")
  if (adminCall && !adminCall.methods.includes(method))
    return fail(405, "Method not allowed", "method_not_allowed")
  if (adminCall && browserOnly.has(adminCall.service) && ns !== "default")
    return fail(
      400,
      "Browser-origin services only use the default namespace",
      "namespace_not_supported",
    )
  if (!create && !control) {
    const known = cachedDenial(fleetDenied, id)
    if (known) return known
  }
  // Unsigned ids are unauthenticated. Hold a miss slot before reading the body or
  // touching admission, so parallel guesses cannot all pass a check that increments later.
  const probing = !create && !control && !grant
  let httpProbe: Probe | undefined
  if (probing) {
    const gate = beginHttp(id, source)
    if (gate.status !== "open") return gate.status === "cached" ? fail(404) : slow()
    httpProbe = gate.probe
  }
  let httpOpen = probing
  try {
    headers.set("x-emulates-key", id)
    let vendorPath: string
    let routedService: string | undefined
    let body: BodyInit | null = null
    let adminToken: string | undefined
    if (create || control) {
      if (control) {
        if (input.has("content-encoding"))
          return fail(400, "Content encoding is not allowed", "invalid_encoding")
        if (request.body && Number(input.get("content-length") ?? 1) > 0)
          return fail(400, "Request body must be empty", "invalid_body")
      }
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
        return fail(405, "Method not allowed", "method_not_allowed")
      vendorPath = `/__admin/${op}`
      body = null
      if (create) {
        adminToken = token() + token()
        body = JSON.stringify({ adminToken })
        headers.set("content-type", "application/json")
      }
    } else if (adminCall) {
      if (input.has("content-encoding"))
        return fail(400, "Content encoding is not allowed", "invalid_encoding")
      if (method === "GET") {
        if (request.body && Number(input.get("content-length") ?? 1) > 0)
          return fail(400, "Request body must be empty", "invalid_body")
      } else {
        const content = await readBody(request)
        if (content === "timeout") return fail(408)
        if (content === false) return fail(413)
        if (content instanceof Blob) headers.set("content-length", String(content.size))
        body = content
      }
      routedService = adminCall.service
      headers.set("x-emulates-service", adminCall.service)
      // Set only here, after every client x-emulates-* header was stripped above.
      headers.set("x-emulates-admin", "1")
      vendorPath = adminCall.path
    } else {
      const service = path?.[2] ?? input.get("x-emulates-service")
      if (!service || !names.includes(service)) return fail(404)
      routedService = service
      headers.set("x-emulates-service", service)
      if (path) headers.set("x-emulates-base-path", `/f/${id}/${service}`)
      vendorPath = path ? (path[3] ?? "/") : url.pathname
      if (isBlockedVendorPath(vendorPath, service)) return fail(403)
      const encoding = input.get("content-encoding")?.trim().toLowerCase()
      if (encoding) {
        if (service === "s3") {
          const content = await readBody(request)
          if (content === "timeout") return fail(408)
          if (content === false) return fail(413)
          if (content instanceof Blob) headers.set("content-length", String(content.size))
          body = content
        } else if (service === "expo-push" && encoding === "gzip") {
          const content = await readGzipBody(request)
          if (content === "timeout") return fail(408)
          if (content === false) return fail(413)
          if (content === "invalid") return fail(400)
          headers.delete("content-encoding")
          if (content instanceof Blob) headers.set("content-length", String(content.size))
          body = content
        } else return fail(400)
      } else {
        const content = await readBody(request)
        if (content === "timeout") return fail(408)
        if (content === false) return fail(413)
        if (content instanceof Blob) headers.set("content-length", String(content.size))
        body = content
      }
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
    if (routedService) responseService.set(response, routedService)
    const isMissing = response.status === 404 && response.headers.get("x-emulates-missing") === "1"
    // Clear browser-origin negative cache as soon as the fleet responds live on the API host.
    if (!isMissing && response.status < 500)
      httpMisses.delete(grant ? `signed-${route.id}` : route.id)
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
      finishHttp(
        id,
        isMissing ? "miss" : response.status >= 500 ? "unknown" : "live",
        60_000,
        httpProbe,
      )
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
    if (httpOpen) cancelHttp(id, httpProbe)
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
  if (url.protocol !== "https:" || input.has("upgrade")) return fail(400)
  const allowedMethods =
    target.service === "github"
      ? ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"]
      : ["GET", "HEAD", "POST", "OPTIONS"]
  if (!allowedMethods.includes(method)) return fail(405)
  if (isBlockedVendorPath(url.pathname, target.service)) return fail(404)
  const source = sourceOf(input.get("cf-connecting-ip"))
  if (await limited(env.SOURCE_LIMIT, source)) return slow()
  const known = cachedDenial(fleetDenied, target.object)
  if (known) return known
  const gate = beginHttp(target.object, source)
  if (gate.status !== "open") return gate.status === "cached" ? inactive() : slow()
  const httpProbe = gate.probe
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
    if (content instanceof Blob && method !== "GET" && method !== "HEAD")
      headers.set("content-length", String(content.size))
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
      httpProbe,
    )
    if (missing) {
      await response.body?.cancel()
      return inactive()
    }
    return response
  } finally {
    if (httpOpen) cancelHttp(target.object, httpProbe)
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
    const rawType = response.headers.get("content-type") ?? ""
    const headers = new Headers({
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "https://emulates.dev",
      vary: "Origin",
      "access-control-allow-methods": "GET, HEAD, POST, DELETE, OPTIONS, PUT, PATCH",
      "access-control-allow-headers":
        "authorization, content-type, x-emulates-namespace, x-emulates-fleet, x-emulates-service",
    })
    if (response.status !== 204 && response.status !== 304) {
      headers.set(
        "content-type",
        /^application\/(?:[a-z0-9.+-]+\+)?json\b/i.test(rawType)
          ? "application/json"
          : "text/plain",
      )
    }
    if (url.pathname === "/v1/transparency" && response.ok)
      headers.set("cache-control", "public,max-age=60")
    if (url.pathname === "/healthz" && response.ok && env.HOSTED_REVISION)
      headers.set("x-emulates-revision", env.HOSTED_REVISION)
    if (url.pathname === "/healthz" && response.ok && env.TCP_ENABLED === "1") {
      headers.set("x-emulates-tcp", "enabled")
      for (const name of tcpServices.keys()) headers.set(`x-emulates-${name}`, "enabled")
    }
    for (const key of [
      "retry-after",
      "request-id",
      "stripe-version",
      "x-request-id",
      "idempotent-replayed",
      "stripe-should-retry",
      "x-twilio-error-code",
    ]) {
      const value = response.headers.get(key)
      if (value) headers.set(key, value)
    }
    const isS3 = response.status !== 101 && responseService.get(response) === "s3"
    // Object storage answers in headers: ETags for multipart uploads, ranges, metadata and the
    // stored content type. Anything a browser could run stays text/plain under the sandbox.
    if (isS3) {
      for (const [key, value] of response.headers) {
        if (
          /^(?:etag|last-modified|content-range|accept-ranges|content-disposition|content-language|content-length|content-md5|content-encoding|location|vary|expires|x-minio-error-code|x-minio-error-desc)$/.test(
            key,
          ) ||
          (key.startsWith("x-amz-") && key !== "x-amz-website-redirect-location")
        )
          headers.set(key, value)
      }
      const type = response.headers.get("content-type")?.toLowerCase() ?? ""
      if (
        (type && !/html|xml|svg|javascript|ecmascript|wasm|multipart|pdf|xsl/.test(type)) ||
        (type.startsWith("application/xml") &&
          ((request.method !== "GET" && request.method !== "HEAD") ||
            !response.headers.has("etag")))
      )
        headers.set("content-type", type)
    } else if (response.status !== 101) {
      // Preserve safe non-active binary download headers (Twilio WAV recordings, Airtable/Resend/Slack attachments).
      const type = response.headers.get("content-type")?.toLowerCase() ?? ""
      if (
        /^(?:audio\/(?:x-wav|wav|mpeg|mp4|ogg)|image\/(?:png|jpeg|gif|webp)|application\/octet-stream)\b/.test(
          type,
        )
      ) {
        headers.set("content-type", type)
        for (const key of ["content-length", "content-disposition"]) {
          const value = response.headers.get(key)
          if (value) headers.set(key, value)
        }
      }
    }
    return new Response(response.body, { status: response.status, headers })
  },
}
