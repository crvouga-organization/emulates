import { afterEach, beforeEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { Miniflare } from "miniflare"
import { verifyLimits } from "../limits.js"
import { admin, api, create, endpoint, type Fleet, namespace, type Send, smoke } from "./smoke.js"

let mf: Miniflare
let origin: string
const send: Send = async (url, init) => {
  if (!url.startsWith(`${api}/`)) throw new Error("Unexpected target")
  const headers = new Headers(init?.headers)
  headers.set("x-test-source", headers.get("x-test-source") ?? "192.0.2.1")
  return fetch(origin + url.slice(api.length), { ...init, headers, redirect: "error" })
}

// Bun's fetch doesn't implement the undici dispatcher Miniflare uses to redirect
// dispatchFetch. Only connect to the loopback listener and restore edge metadata here.
const edge = `
import worker, { Fleet as FleetImpl, Budget as BudgetImpl } from "./index.js"
import { DurableObject } from "cloudflare:workers"
// Keep each test in one quota window even on minute/hour/day boundaries.
Date.now = () => ${Date.now()}
// Miniflare's SQL inspection API requires RPC. Keep these wrappers out of production.
export class Fleet extends DurableObject {
  impl = new FleetImpl(this.ctx, this.env)
  fetch(request) { return this.impl.fetch(request) }
  alarm() { return this.impl.alarm() }
}
export class Budget extends DurableObject {
  impl = new BudgetImpl(this.ctx, this.env)
  fetch(request) { return this.impl.fetch(request) }
}
export default {
  fetch(request, env, ctx) {
    const url = new URL(request.url)
    const incoming = new Request("${api}" + url.pathname + url.search, request)
    incoming.headers.set("cf-connecting-ip", request.headers.get("x-test-source"))
    incoming.headers.delete("x-test-source")
    if (request.headers.has("x-test-no-fleets")) return worker.fetch(incoming, {BUDGET:env.BUDGET}, ctx)
    return worker.fetch(incoming, env, ctx)
  }
}
`

beforeEach(async () => {
  const dir = join(import.meta.dir, "../dist")
  const modules: Record<string, { type: "esm"; contents: string }> = {
    "edge.js": { type: "esm", contents: edge },
  }
  for (const path of await readdir(dir, { recursive: true })) {
    if (path.endsWith(".js"))
      modules[path] = { type: "esm", contents: await readFile(join(dir, path), "utf8") }
  }
  mf = new Miniflare({
    unsafeInspectDurableObjects: true,
    workers: [
      {
        config: {
          name: "fleet",
          compatibilityDate: "2026-10-01",
          manifest: { mainModule: "edge.js", modules },
          exports: {
            Fleet: { type: "durable-object", storage: "sqlite" },
            Budget: { type: "durable-object", storage: "sqlite" },
          },
          env: {
            FLEETS: { type: "durable-object", worker: "fleet", exportName: "Fleet" },
            BUDGET: { type: "durable-object", worker: "fleet", exportName: "Budget" },
          },
        },
      },
    ],
  } as ConstructorParameters<typeof Miniflare>[0])
  origin = (await mf.ready).origin
}, 30_000)

afterEach(async () => {
  await mf?.dispose()
})

const object = (fleet: Fleet) => ({ name: createHash("sha256").update(fleet.id).digest("hex") })
const evict = (fleet: Fleet) => mf.unsafeEvictDurableObject("fleet", "Fleet", object(fleet))

test("deployment uses current Cloudflare spending limits without imposing a local ceiling", () => {
  const workers = {
    product_id: "workers",
    action: "usage_block",
    enabled: true,
    threshold_cents: 500,
  }
  const objects = { ...workers, product_id: "durable_objects", threshold_cents: 1500 }
  const verify = (...result: unknown[]) => verifyLimits({ success: true, result })
  for (const threshold of [1, 1501, 5000, 100000]) {
    const reports: unknown[] = []
    verifyLimits(
      { success: true, result: [workers, { ...objects, threshold_cents: threshold }] },
      (limits) => reports.push(limits),
    )
    expect(reports).toEqual([{ workers: workers.threshold_cents, durable_objects: threshold }])
  }
  expect(() => verify(workers)).toThrow()
  expect(() => verify(objects)).toThrow()
  expect(() => verify(workers, { ...objects, enabled: false })).toThrow()
  expect(() => verify(workers, { ...objects, action: "notification" })).toThrow()
  expect(() => verify(workers, { ...objects, threshold_cents: 0 })).toThrow()
  expect(() => verify(workers, { ...objects, threshold_cents: "500" })).toThrow()
  expect(() => verifyLimits({ success: false, result: [workers, objects] })).toThrow()
})

test("health checks both bindings without spending admission quota", async () => {
  const health = new URL("/healthz", api).href
  expect((await send(health, { headers: { "x-test-no-fleets": "1" } })).status).toBe(503)
  const response = await send(health)
  expect(response.status).toBe(200)
  expect(response.headers.get("cache-control")).toContain("no-store")
  const budget = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: "global" })
  expect(await budget.exec("SELECT * FROM quota")).toHaveLength(0)
})

test("real Stripe SDK, two fleets, parallel namespaces and cross-service reset across eviction", async () => {
  await smoke(send, evict)
}, 30_000)

test("service aliases do not expose controls or permit routing overrides", async () => {
  const fleet = await create(send)
  const headers = { "x-mockingbird-service": "resend", "x-mockingbird-fleet": fleet.id }
  for (const path of ["/__admin/status", "/__admin/health", "/__admin/ns/a/__admin/outbox"]) {
    for (const base of [api, fleet.urls.resend]) {
      const response = await send(base + path, { headers })
      expect(response.status).toBeGreaterThanOrEqual(400)
      expect(response.status).toBeLessThan(500)
    }
  }
  const status = await admin(send, fleet, "status")
  expect(await status.json()).toMatchObject({ loaded: [], writes: 0, bytes: 0 })
  const response = await send(`${fleet.urls.stripe}/v1/customers`, {
    headers: { ...headers, authorization: "Bearer sk_test_mockingbird" },
  })
  expect(response.status).toBe(200)
  expect(await (await admin(send, fleet, "status")).json()).toMatchObject({ loaded: ["stripe"] })
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
})

test("browser access is restricted to the docs origin and vendor responses cannot set cookies", async () => {
  const preflight = await send(endpoint, {
    method: "OPTIONS",
    headers: { origin: "https://mockingbird.codes" },
  })
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get("access-control-allow-origin")).toBe("https://mockingbird.codes")
  expect(
    (await send(endpoint, { method: "POST", headers: { origin: "https://example.com" } })).status,
  ).toBe(403)
  const fleet = await create(send)
  const response = await send(`${fleet.urls.resend}/emails`, {
    headers: { authorization: "Bearer re_test" },
  })
  expect(response.headers.get("set-cookie")).toBeNull()
  expect(response.headers.get("cache-control")).toContain("no-store")
  expect(response.headers.get("content-security-policy")).toContain("sandbox")
  expect(response.headers.get("x-content-type-options")).toBe("nosniff")
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
})

test("inactivity expires a fleet after eviction", async () => {
  const fleet = await create(send)
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", object(fleet))
  await storage.exec("UPDATE fleet SET usedAt = 0")
  await evict(fleet)
  expect((await admin(send, fleet, "status")).status).toBe(404)
})

test("namespace ceiling and persisted state ceiling apply across services", async () => {
  const fleet = await create(send)
  const emails = `${fleet.urls.resend}/emails`
  const headers = { authorization: "Bearer re_test", "content-type": "application/json" }
  for (let i = 0; i < 20; i++) {
    const response = await send(emails, { headers: { ...headers, [namespace]: `test-${i}` } })
    expect(response.status).toBe(200)
  }
  expect((await send(`${fleet.urls.stripe}/v1/customers`, { headers })).status).toBe(429)
  const write = () =>
    send(emails, {
      method: "POST",
      headers: { ...headers, [namespace]: "test-0" },
      body: JSON.stringify({
        from: "sender@example.com",
        to: ["user@example.com"],
        subject: "Synthetic",
        text: "a".repeat(220_000),
      }),
    })
  let count = 0
  while (count < 24) {
    const response = await write()
    if (response.status === 507) break
    expect(response.status).toBe(200)
    count++
  }
  expect(count).toBeGreaterThan(0)
  expect(count).toBeLessThan(24)
  await evict(fleet)
  const list = await send(`${emails}?limit=100`, { headers: { ...headers, [namespace]: "test-0" } })
  expect(((await list.json()) as { data: unknown[] }).data).toHaveLength(count)
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
}, 30_000)

test("creation throttling counts one source across distinct fleet capabilities", async () => {
  for (let i = 0; i < 10; i++) {
    const fleet = await create(send)
    expect((await admin(send, fleet, "delete")).ok).toBe(true)
  }
  expect((await send(endpoint, { method: "POST" })).status).toBe(429)
  const response = await send(endpoint, {
    method: "POST",
    headers: { "x-test-source": "192.0.2.2" },
  })
  expect(response.status).toBe(201)
}, 30_000)

test("global admission closes before a new source or a fresh fleet can bypass it", async () => {
  const fleet = await create(send)
  const budget = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: "global" })
  await budget.exec("UPDATE quota SET creates=500")
  const next = () => send(endpoint, { method: "POST", headers: { "x-test-source": "192.0.2.2" } })
  expect((await next()).status).toBe(429)
  expect((await admin(send, fleet, "status")).status).toBe(200)
  await budget.exec("UPDATE quota SET calls=30000, creates=1")
  expect((await admin(send, fleet, "status")).status).toBe(429)
  expect((await next()).status).toBe(429)
})

test("minute and daily call limits persist across eviction", async () => {
  const fleet = await create(send)
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", object(fleet))
  const read = () =>
    send(`${fleet.urls.resend}/emails`, { headers: { authorization: "Bearer re_test" } })
  expect((await read()).status).toBe(200)
  for (const [calls, daily] of [
    [120, 120],
    [1, 2000],
  ] as const) {
    await storage.exec(
      "UPDATE fleet SET usage=json_set(usage, '$.calls', ?, '$.daily', ?)",
      calls,
      daily,
    )
    await evict(fleet)
    expect((await read()).status).toBe(429)
  }
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
})
