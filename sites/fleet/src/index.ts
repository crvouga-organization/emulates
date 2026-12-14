import { routeToFleet } from "@crvouga/mockingbird-fleet/cloudflare"
import { services } from "./fleet.js"

export { Budget } from "./budget.js"
export { Fleet } from "./fleet.js"

type Objects = { getByName(id: string): { fetch(request: Request): Promise<Response> } }
type Env = {
  ASSETS: { fetch(request: Request): Promise<Response> }
  FLEETS: Objects
  BUDGET: Objects
}
const origin = "https://fleet.mockingbird.codes"
const names = Object.keys(services)
const namespace = "x-mockingbird-namespace"
const idPattern = /^[0-9a-f]{32}$/
const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")
const token = () => hex(crypto.getRandomValues(new Uint8Array(16)))
const fail = (status: number) => Response.json({ error: "Request rejected" }, { status })
let closedUntil = 0

async function admit(env: Env, source?: string) {
  if (Date.now() < closedUntil) return fail(429)
  const headers = new Headers()
  if (source) {
    const hour = Math.floor(Date.now() / 3600000)
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(`${hour}/${source}`),
    )
    headers.set("source", hex(new Uint8Array(digest)))
  }
  const decision = await env.BUDGET.getByName("global").fetch(new Request(origin, { headers }))
  if (decision.ok) return
  closedUntil = Number(decision.headers.get("closed-until"))
  return decision
}

async function readBody(request: Request) {
  if (!request.body) return null
  const limit = 256 * 1024
  if (Number(request.headers.get("content-length")) > limit) return false
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) return new Blob(chunks as BlobPart[])
    size += chunk.value.byteLength
    if (size > limit) {
      void reader.cancel().catch(() => {})
      return false
    }
    chunks.push(chunk.value)
  }
}

async function gateway(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url)
  const { method } = request
  const input = request.headers
  if (url.protocol !== "https:" || input.has("upgrade") || input.has("content-encoding"))
    return fail(400)
  const browser = input.get("origin")
  if (browser && browser !== "https://mockingbird.codes") return fail(403)
  if (method === "OPTIONS") return new Response(null, { status: 204 })
  if (method === "GET" && url.pathname === "/healthz") {
    const probes = await Promise.all([
      env.BUDGET.getByName("global").fetch(new Request(`${origin}/healthz`)),
      env.FLEETS.getByName("health").fetch(new Request(`${origin}/healthz`)),
    ])
    return probes.every((r) => r.status === 204) ? Response.json({ ok: true }) : fail(503)
  }
  const create = method === "POST" && url.pathname === "/v1/fleets"
  const control = /^\/v1\/fleets\/([0-9a-f]{32})(?:\/(reset|status))?$/.exec(url.pathname)
  const path = /^\/f\/([0-9a-f]{32})\/([a-z0-9-]+)(\/.*)?$/.exec(url.pathname)
  const headers = new Headers(input)
  const ns = headers.get(namespace) ?? "default"
  if (!/^[A-Za-z0-9_.-]{1,64}$/.test(ns)) return fail(400)
  for (const name of [...headers.keys()]) {
    if (
      name.startsWith("x-mockingbird-") ||
      ["cookie", "referer", "forwarded", "content-length", "origin"].includes(name)
    )
      headers.delete(name)
  }
  headers.set(namespace, ns)
  const id = create ? token() : (control?.[1] ?? path?.[1] ?? input.get("x-mockingbird-fleet"))
  if (!id || !idPattern.test(id)) return fail(404)
  headers.set("x-mockingbird-key", id)
  let vendorPath: string
  let body: BodyInit | null = null
  let adminToken: string | undefined
  if (create || control) {
    if (request.body && Number(input.get("content-length") ?? 1) > 0) return fail(400)
    const op = create ? "create" : (control?.[2] ?? "delete")
    if (
      method !==
      (
        { create: "POST", delete: "DELETE", reset: "POST", status: "GET" } as Record<string, string>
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
  } else {
    const service = path?.[2] ?? input.get("x-mockingbird-service")
    if (!service || !names.includes(service)) return fail(404)
    headers.set("x-mockingbird-service", service)
    vendorPath = path ? (path[3] ?? "/") : url.pathname
    if (/^\/[/%_]/.test(vendorPath) || /%(?:2f|5c|25)/i.test(vendorPath)) return fail(403)
    const content = await readBody(request)
    if (content === false) return fail(413)
    body = content
  }
  const denied = await admit(env, create ? (input.get("cf-connecting-ip") ?? "unknown") : undefined)
  if (denied) return denied
  const route = await routeToFleet(
    new Request(origin + vendorPath + url.search, { method, headers, body, redirect: "manual" }),
    { services: names, objectPer: "key" },
  )
  if (route instanceof Response) return route
  const response = await env.FLEETS.getByName(route.id).fetch(route.request)
  if (!adminToken || !response.ok) return response
  await response.body?.cancel()
  const urls = Object.fromEntries(names.map((name) => [name, `${origin}/f/${id}/${name}`]))
  return Response.json({ id, adminToken, urls }, { status: 201 })
}

export default {
  async fetch(request: Request, env: Env) {
    if (new URL(request.url).origin !== origin) return env.ASSETS.fetch(request)
    const response = await gateway(request, env).catch(() => fail(503))
    // Never let an emulator serve active content or set cookies on the parent domain.
    const headers = new Headers({
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; sandbox; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
      "content-type": response.headers.get("content-type")?.startsWith("application/json")
        ? "application/json"
        : "text/plain",
      "access-control-allow-origin": "https://mockingbird.codes",
      "access-control-allow-methods": "GET, POST, DELETE, OPTIONS, PUT, PATCH",
      "access-control-allow-headers":
        "authorization, content-type, x-mockingbird-namespace, x-mockingbird-fleet, x-mockingbird-service",
    })
    for (const key of ["retry-after", "request-id", "stripe-version", "x-request-id"]) {
      const value = response.headers.get(key)
      if (value) headers.set(key, value)
    }
    return new Response(response.body, { status: response.status, headers })
  },
}
