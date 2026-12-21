import { afterEach, beforeEach, expect, test } from "bun:test"
import { createHash, createHmac } from "node:crypto"
import { readdir, readFile } from "node:fs/promises"
import { join } from "node:path"
import { gunzipSync } from "node:zlib"
import {
  CreateBucketCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3"
import { createNotificationHarness } from "@crvouga/emulates-notifications"
import { Miniflare } from "miniflare"
import twilio from "twilio"
import { verifyLimits } from "../limits.js"
import { calculate } from "../pressure.js"
import { EXTENDED, ROWS, TCP_CALLS, TCP_SECONDS } from "../src/tcp-budget.js"
import { verifyRollback } from "./rollback.js"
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
const credential = crypto.randomUUID().replaceAll("-", "").repeat(2)
const webhookKey = crypto.randomUUID()
const signingKey = crypto.randomUUID()
const relay = "198.51.100.7"
const frozen = Date.now()
const edge = `
import worker, { Fleet as FleetImpl, Budget as BudgetImpl } from "./index.js"
import { DurableObject } from "cloudflare:workers"
// Keep each test in one quota window even on minute/hour/day boundaries.
Date.now = () => ${frozen}
// Miniflare's SQL inspection API requires RPC. Keep these wrappers out of production.
export class Fleet extends DurableObject {
  impl = new FleetImpl(this.ctx, {...this.env,ARCHIVE_MIN_BYTES:"1"})
  async fetch(request) { if(request.headers.has("x-test-alarm")){await this.impl.alarm();return new Response("ok")} return this.impl.fetch(request) }
  alarm() { return this.impl.alarm() }
}
export class Budget extends DurableObject {
  impl = new BudgetImpl(this.ctx, this.env)
  fetch(request) { return this.impl.fetch(request) }
}
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url)
    const host = request.headers.get("x-test-host")
    const incoming = new Request((host ? "https://" + host : "${api}") + url.pathname + url.search, request)
    incoming.headers.set("cf-connecting-ip", request.headers.get("x-test-source"))
    incoming.headers.delete("x-test-source")
    incoming.headers.delete("x-test-host")
    if(request.headers.has("x-test-alarm"))return env.FLEETS.getByName(request.headers.get("x-test-alarm")).fetch(incoming)
    if(request.headers.has("x-test-signed")) {
      env.FLEET_SIGNING_KEY="${signingKey}"
      env.TCP_ENABLED="1"
      env.FLEET_RETENTION_DAYS=request.headers.has("x-test-extended")?"45":"7"
    }
    if (request.headers.has("x-test-tight")) env.SOURCE_LIMIT = env.TIGHT_LIMIT
    // A 101 cannot cross the loopback hop. Upgrade inside workerd and report the outcome.
    if (request.headers.has("x-test-tcp")) {
      const headers = new Headers(incoming.headers)
      headers.set("upgrade", "websocket")
      const response = await worker.fetch(new Request("${api}/v1/postgres", { headers }), {...env,RELAY_ADDRESSES:"${relay}"}, ctx)
      response.webSocket?.accept()
      response.webSocket?.close(1000)
      return Response.json({ status: response.status, retry: response.headers.get("retry-after"), body: response.status === 101 ? "" : await response.text() })
    }
    const budget = request.headers.get("x-test-budget")
    if (budget) return env.BUDGET.getByName(budget).fetch(incoming)
    if (request.headers.has("x-test-no-fleets")) return worker.fetch(incoming, {BUDGET:env.BUDGET}, ctx)
    return worker.fetch(incoming, {...env,SPONSORS_LOGIN:"fixture",SPONSORS_WEBHOOK_SECRET:"${webhookKey}",BUDGET_VERIFIER:"${createHash("sha256").update(credential).digest("hex")}",HOSTED_REVISION:"fixture"}, ctx)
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
            FLEET_ARCHIVE: { type: "r2", name: "test-archive" },
            FLEETS: { type: "durable-object", worker: "fleet", exportName: "Fleet" },
            BUDGET: { type: "durable-object", worker: "fleet", exportName: "Budget" },
            SOURCE_LIMIT: {
              type: "rate-limit",
              namespace: "41001",
              simple: { limit: 600, period: 60 },
            },
            CREATE_LIMIT: {
              type: "rate-limit",
              namespace: "41002",
              simple: { limit: 60, period: 60 },
            },
            TIGHT_LIMIT: {
              type: "rate-limit",
              namespace: "41003",
              simple: { limit: 3, period: 60 },
            },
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
  expect(response.headers.get("x-emulates-revision")).toBe("fixture")
  const budget = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: "global" })
  expect(await budget.exec("SELECT * FROM quota")).toHaveLength(0)
})

test("real Stripe SDK, two fleets, parallel namespaces and cross-service reset across eviction", async () => {
  await smoke(send, evict)
}, 30_000)

test("service aliases do not expose controls or permit routing overrides", async () => {
  const fleet = await create(send)
  const headers = { "x-emulates-service": "resend", "x-emulates-fleet": fleet.id }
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
    headers: { ...headers, authorization: "Bearer sk_test_emulates" },
  })
  expect(response.status).toBe(200)
  expect(await (await admin(send, fleet, "status")).json()).toMatchObject({ loaded: ["stripe"] })
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
})

test("browser access is restricted to the docs origin and vendor responses cannot set cookies", async () => {
  const preflight = await send(endpoint, {
    method: "OPTIONS",
    headers: { origin: "https://emulates.dev" },
  })
  expect(preflight.status).toBe(204)
  expect(preflight.headers.get("access-control-allow-origin")).toBe("https://emulates.dev")
  expect(
    (await send(endpoint, { method: "POST", headers: { origin: "https://example.com" } })).status,
  ).toBe(403)
  const fleet = await create(send)
  const response = await send(`${fleet.urls.resend}/emails`, {
    headers: { authorization: "Bearer re_test" },
  })
  expect(response.headers.get("set-cookie")).toBeNull()
  expect(response.headers.get("cache-control")).toContain("no-store")
  expect(response.headers.get("x-emulates-revision")).toBeNull()
  expect(response.headers.get("content-security-policy")).toContain("sandbox")
  expect(response.headers.get("x-content-type-options")).toBe("nosniff")
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
})

test("Twilio and Resend land in an inbox only the fleet's admin token can read", async () => {
  const fleet = await create(send)
  const account = `AC${"0".repeat(32)}`
  const twilio = (path: string, form: Record<string, string>) =>
    send(`${fleet.urls.twilio}${path}`, {
      method: "POST",
      headers: {
        authorization: `Basic ${btoa(`${account}:fixture-token`)}`,
        "content-type": "application/x-www-form-urlencoded",
        [namespace]: "inbox",
      },
      body: new URLSearchParams(form).toString(),
    })
  const sms = await twilio(`/api/2010-04-01/Accounts/${account}/Messages.json`, {
    To: "+15005550006",
    From: "+15005550001",
    Body: "Your table is ready",
  })
  expect(sms.status).toBe(201)
  const service = await twilio("/verify/v2/Services", { FriendlyName: "Fixture" })
  expect(service.status).toBe(201)
  const { sid } = (await service.json()) as { sid: string }
  const verification = await twilio(`/verify/v2/Services/${sid}/Verifications`, {
    To: "+15005550006",
    Channel: "sms",
  })
  expect(verification.status).toBe(201)
  const email = await send(`${fleet.urls.resend}/emails`, {
    method: "POST",
    headers: {
      authorization: "Bearer re_test",
      "content-type": "application/json",
      [namespace]: "inbox",
    },
    body: JSON.stringify({
      from: "app@example.com",
      to: "user@example.com",
      subject: "Welcome",
      text: "Hello",
    }),
  })
  expect(email.ok).toBe(true)
  const inbox = (service: string, init: RequestInit = {}, ns = "inbox") =>
    send(`${endpoint}/${fleet.id}/admin/${service}/outbox`, {
      ...init,
      headers: { authorization: `Bearer ${fleet.adminToken}`, [namespace]: ns, ...init.headers },
    })
  const texts = (await (await inbox("twilio")).json()) as {
    messages: { body: string; kind: string; code?: string }[]
  }
  expect(texts.messages.map((m) => m.kind).sort()).toEqual(["sms", "verify"])
  expect(texts.messages.find((m) => m.kind === "sms")?.body).toBe("Your table is ready")
  expect(texts.messages.find((m) => m.kind === "verify")?.code).toMatch(/^\d{4,10}$/)
  const mail = (await (await inbox("resend")).json()) as { messages: { subject: string }[] }
  expect(mail.messages.map((m) => m.subject)).toEqual(["Welcome"])
  // The notification harness reads the same inbox with the admin token as its transport.
  const harness = createNotificationHarness({
    services: {
      resend: { url: fleet.urls.resend, adminUrl: `${endpoint}/${fleet.id}/admin/resend` },
      twilio: { url: fleet.urls.twilio, adminUrl: `${endpoint}/${fleet.id}/admin/twilio` },
    },
    fetch: (request) => {
      const headers = new Headers(request.headers)
      headers.set("authorization", `Bearer ${fleet.adminToken}`)
      return send(request.url, { headers })
    },
    pollIntervalMs: 0,
  })
  try {
    const seen = await harness.list({ namespace: "inbox" })
    expect(seen.map((n) => n.channel).sort()).toEqual(["email", "sms", "sms"])
    expect(seen.find((n) => n.channel === "email")?.email?.subject).toBe("Welcome")
    expect(seen.find((n) => n.sms?.code)?.to).toBe("+15005550006")
  } finally {
    harness.close()
  }
  // Another namespace has sent nothing, and reading it never opens an emulator.
  expect(await (await inbox("resend", {}, "other")).json()).toEqual({ messages: [] })
  // Only the owner reads it, only with GET, and only these two emulators expose it.
  expect((await inbox("twilio", { headers: { authorization: "Bearer nope" } })).status).toBe(401)
  expect((await inbox("twilio", { headers: { authorization: "" } })).status).toBe(401)
  expect((await inbox("twilio", { method: "DELETE" })).status).toBe(405)
  expect((await inbox("stripe")).status).toBe(404)
  for (const path of ["/__admin/outbox", "/__admin/ns/inbox/__admin/outbox"]) {
    const response = await send(fleet.urls.twilio + path, {
      headers: { "x-emulates-outbox": "1", authorization: `Bearer ${fleet.adminToken}` },
    })
    expect(response.status).toBe(403)
  }
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
})

test("sign-in and GitHub answer on the fleet's own origins, with pages, redirects and cookies", async () => {
  const fleet = await create(send)
  const { origins } = fleet
  expect(Object.keys(origins).sort()).toEqual(["github", "google", "oidc"])
  for (const url of Object.values(origins))
    expect(url).toMatch(/^https:\/\/(?:google|oidc|github)-u[a-z2-7]{52}\.emulates\.dev$/)
  // The origin names the fleet without being its key.
  expect(Object.values(origins).join()).not.toContain(fleet.id)
  // Browser emulators never answer on the API host.
  expect(Object.keys(fleet.urls)).not.toContain("github")
  expect((await send(`${api}/f/${fleet.id}/github/user`)).status).toBe(404)
  const visit = (base: string, path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    headers.set("x-test-host", new URL(base).host)
    headers.set("x-test-source", "192.0.2.1")
    return fetch(origin + path, { ...init, headers, redirect: "manual" })
  }
  const form = (body: Record<string, string>): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(body).toString(),
  })
  const owner = (name: string, operation: string, init: RequestInit = {}) =>
    send(`${endpoint}/${fleet.id}/admin/${name}/${operation}`, {
      ...init,
      headers: {
        authorization: `Bearer ${fleet.adminToken}`,
        "content-type": "application/json",
        ...init.headers,
      },
    })
  const callback = "https://app.example.test/callback"
  const client = { id: "app", name: "App", secret: "fixture-secret", redirectUris: [callback] }
  const register = (init: RequestInit = {}) =>
    owner("google", "clients", { method: "POST", body: JSON.stringify(client), ...init })
  expect((await register({ headers: { authorization: "Bearer nope" } })).status).toBe(401)
  expect((await register()).status).toBe(201)
  expect((await owner("google", "sessions")).status).toBe(404)
  expect((await owner("google", "clients", { method: "DELETE" })).status).toBe(405)
  expect((await owner("stripe", "clients")).status).toBe(404)

  const discovery = (await (
    await visit(origins.google, "/.well-known/openid-configuration")
  ).json()) as { issuer: string; authorization_endpoint: string }
  expect(discovery.issuer).toBe(origins.google)
  expect(discovery.authorization_endpoint.startsWith(`${origins.google}/`)).toBe(true)
  const query = new URLSearchParams({
    client_id: "app",
    redirect_uri: callback,
    response_type: "code",
    scope: "openid email",
    state: "s1",
    nonce: "n1",
  })
  // An unregistered callback is refused on the page, never redirected to.
  const stray = await visit(
    origins.google,
    `/o/oauth2/v2/auth?${query.toString().replace(encodeURIComponent(callback), encodeURIComponent("https://elsewhere.example.test/"))}`,
  )
  expect(stray.headers.get("location")).toBeNull()
  const authorize = await visit(origins.google, `/o/oauth2/v2/auth?${query}`)
  expect(authorize.status).toBe(200)
  expect(authorize.headers.get("content-type")).toContain("text/html")
  const policy = authorize.headers.get("content-security-policy") ?? ""
  expect(policy).not.toContain("sandbox")
  expect(policy).toContain("frame-ancestors 'none'")
  expect(authorize.headers.get("x-robots-tag")).toContain("noindex")
  expect(authorize.headers.get("x-frame-options")).toBe("DENY")
  const page = await authorize.text()
  expect(page).toContain('data-testid="emulates-hosted-note"')
  expect(page).toContain('data-testid="oauth-mock-account-test-user"')
  const transaction = /name="transaction" value="([^"]+)"/.exec(page)?.[1] ?? ""
  expect(transaction).not.toBe("")
  const consent = await visit(
    origins.google,
    "/interaction",
    form({ transaction, action: "select", account: "test-user" }),
  )
  expect(consent.status).toBe(200)
  const allowed = await visit(
    origins.google,
    "/interaction",
    form({ transaction, action: "allow" }),
  )
  expect(allowed.status).toBe(302)
  const location = new URL(allowed.headers.get("location") ?? "")
  expect(location.origin + location.pathname).toBe(callback)
  expect(location.searchParams.get("state")).toBe("s1")
  const cookie = allowed.headers.get("set-cookie") ?? ""
  expect(cookie).toMatch(/^mb_session=/)
  expect(cookie).toContain("Secure")
  expect(cookie).toMatch(/SameSite=Lax/i)
  expect(cookie).not.toMatch(/domain=/i)
  const tokens = (await (
    await visit(
      origins.google,
      "/token",
      form({
        grant_type: "authorization_code",
        code: location.searchParams.get("code") ?? "",
        redirect_uri: callback,
        client_id: "app",
        client_secret: "fixture-secret",
      }),
    )
  ).json()) as { access_token: string; id_token: string }
  const claims = JSON.parse(
    Buffer.from(tokens.id_token.split(".")[1] ?? "", "base64url").toString(),
  ) as Record<string, unknown>
  expect(claims).toMatchObject({
    iss: origins.google,
    aud: "app",
    email: "test.user@example.test",
    nonce: "n1",
  })
  const userinfo = await visit(origins.google, "/oauth2/v3/userinfo", {
    headers: { authorization: `Bearer ${tokens.access_token}` },
  })
  expect(((await userinfo.json()) as { email: string }).email).toBe("test.user@example.test")
  // The emulator's own controls stay private on its origin.
  expect((await visit(origins.google, "/__admin/clients")).status).toBe(404)
  // Each provider is its own issuer.
  const oidc = (await (await visit(origins.oidc, "/.well-known/openid-configuration")).json()) as {
    issuer: string
  }
  expect(oidc.issuer).toBe(origins.oidc)

  // GitHub: the OAuth app sign-in page, its redirect, and the REST API with the token.
  const github = await visit(
    origins.github,
    `/login/oauth/authorize?${new URLSearchParams({ client_id: "Iv1.fixture", redirect_uri: callback, scope: "repo", state: "g1" })}`,
  )
  expect(github.status).toBe(200)
  expect(await github.text()).toContain('name="login" value="admin"')
  const back = await visit(
    origins.github,
    "/login/oauth/callback",
    form({
      login: "admin",
      redirect_uri: callback,
      scope: "repo",
      state: "g1",
      client_id: "Iv1.fixture",
    }),
  )
  expect(back.status).toBe(302)
  const code = new URL(back.headers.get("location") ?? "").searchParams.get("code") ?? ""
  const exchanged = (await (
    await visit(origins.github, "/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ client_id: "Iv1.fixture", client_secret: "fixture", code }),
    })
  ).json()) as { access_token: string }
  const me = await visit(origins.github, "/user", {
    headers: { authorization: `Bearer ${exchanged.access_token}` },
  })
  expect(((await me.json()) as { login: string }).login).toBe("admin")

  // A label nobody holds is a cheap 404; a non-canonical spelling is not an origin at all.
  const nobody = origins.google.replace(/-u[a-z2-7]{52}/, `-u${"a".repeat(52)}`)
  expect((await visit(nobody, "/.well-known/openid-configuration")).status).toBe(404)
  const misspelt = origins.google.replace(/[a-z2-7](?=\.emulates\.dev$)/, "b")
  expect((await visit(misspelt, "/.well-known/openid-configuration")).status).toBe(404)
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
  expect((await visit(origins.google, "/.well-known/openid-configuration")).status).toBe(404)
}, 30_000)

test("TMDB and YouTube serve one synthetic catalog whose trailers resolve on both", async () => {
  const fleet = await create(send)
  const tmdb = (path: string) =>
    send(`${fleet.urls.tmdb}${path}`, { headers: { authorization: "Bearer mock_tmdb_token" } })
  expect((await send(`${fleet.urls.tmdb}/3/movie/popular`)).status).toBe(401)
  const popular = (await (await tmdb("/3/movie/popular?page=1")).json()) as {
    page: number
    total_pages: number
    results: { id: number; title: string }[]
  }
  expect(popular.page).toBe(1)
  expect(popular.results.length).toBeGreaterThan(0)
  const movie = popular.results[0] as { id: number; title: string }
  const details = (await (await tmdb(`/3/movie/${movie.id}?append_to_response=videos`)).json()) as {
    title: string
    videos: { results: { site: string; key: string }[] }
  }
  expect(details.title).toBe(movie.title)
  const trailer = details.videos.results.find((video) => video.site === "YouTube")
  expect(trailer).toBeDefined()
  const videos = (await (
    await send(
      `${fleet.urls.youtube}/youtube/v3/videos?part=snippet&id=${trailer?.key}&key=mock_youtube_key`,
    )
  ).json()) as { items: { id: string }[] }
  expect(videos.items.map((item) => item.id)).toEqual([trailer?.key ?? ""])
  const missing = await send(`${fleet.urls.youtube}/youtube/v3/search?part=snippet&q=x`)
  expect(missing.status).toBe(403)
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
})

test("S3 keeps object headers, refuses active content types and streaming listeners", async () => {
  const fleet = await create(send)
  const s3 = (path: string, init: RequestInit = {}) =>
    send(`${fleet.urls.s3}${path}`, {
      ...init,
      headers: { authorization: "AWS4-HMAC-SHA256 Credential=fixture", ...init.headers },
    })
  expect((await s3("/assets", { method: "PUT" })).status).toBe(200)
  const put = await s3("/assets/logo.png", {
    method: "PUT",
    headers: { "content-type": "image/png", "x-amz-meta-owner": "fixture" },
    body: new Uint8Array([137, 80, 78, 71]),
  })
  expect(put.status).toBe(200)
  const etag = put.headers.get("etag")
  expect(etag).toMatch(/^"[0-9a-f]+"$/)
  const get = await s3("/assets/logo.png")
  expect(get.headers.get("content-type")).toBe("image/png")
  expect(get.headers.get("etag")).toBe(etag)
  expect(get.headers.get("x-amz-meta-owner")).toBe("fixture")
  expect(get.headers.get("last-modified")).toBeTruthy()
  expect([...new Uint8Array(await get.arrayBuffer())]).toEqual([137, 80, 78, 71])
  const range = await s3("/assets/logo.png", { headers: { range: "bytes=1-2" } })
  expect(range.status).toBe(206)
  expect(range.headers.get("content-range")).toBe("bytes 1-2/4")
  await s3("/assets/page.html", {
    method: "PUT",
    headers: { "content-type": "text/html" },
    body: "<script>alert(1)</script>",
  })
  const page = await s3("/assets/page.html")
  expect(page.headers.get("content-type")).toBe("text/plain")
  expect(page.headers.get("content-security-policy")).toContain("sandbox")
  expect((await s3("/assets?events=s3:ObjectCreated:*")).status).toBe(501)
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
})

test("the real S3, Twilio and Resend SDKs work against a hosted fleet with only a base URL", async () => {
  const fleet = await create(send)
  const local = (url: string) => origin + url.slice(api.length)
  const source = "192.0.2.1"

  const s3 = new S3Client({
    endpoint: local(fleet.urls.s3),
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
  })
  s3.middlewareStack.add(
    (next) => (args) => {
      ;(args.request as { headers: Record<string, string> }).headers["x-test-source"] = source
      return next(args)
    },
    { step: "build" },
  )
  await s3.send(new CreateBucketCommand({ Bucket: "uploads" }))
  const put = await s3.send(
    new PutObjectCommand({
      Bucket: "uploads",
      Key: "avatars/1.png",
      Body: new Uint8Array([1, 2, 3]),
      ContentType: "image/png",
      Metadata: { owner: "fixture" },
    }),
  )
  expect(put.ETag).toMatch(/^"[0-9a-f]+"$/)
  const object = await s3.send(new GetObjectCommand({ Bucket: "uploads", Key: "avatars/1.png" }))
  expect(object.ContentType).toBe("image/png")
  expect(object.ETag).toBe(put.ETag)
  expect(object.Metadata).toEqual({ owner: "fixture" })
  expect([...((await object.Body?.transformToByteArray()) ?? [])]).toEqual([1, 2, 3])
  const listed = await s3.send(new ListObjectsV2Command({ Bucket: "uploads", Prefix: "avatars/" }))
  expect(listed.Contents?.map((item) => item.Key)).toEqual(["avatars/1.png"])

  type Options = Parameters<twilio.RequestClient["request"]>[0]
  const base = local(fleet.urls.twilio)
  class FleetClient extends twilio.RequestClient {
    override request(opts: Options): Promise<never> {
      // https://verify.twilio.com/v2/… → <fleet twilio URL>/verify/v2/…
      const uri = opts.uri.replace(/^https:\/\/(\w+)\.twilio\.com/, `${base}/$1`)
      return super.request({
        ...opts,
        uri,
        headers: { ...opts.headers, "x-test-source": source },
      }) as Promise<never>
    }
  }
  const client = twilio(`AC${"0".repeat(32)}`, "fixture-token", { httpClient: new FleetClient() })
  const sms = await client.messages.create({
    to: "+15005550006",
    from: "+15005550001",
    body: "Your order shipped",
  })
  expect(sms.sid).toMatch(/^SM/)
  const verify = await client.verify.v2.services.create({ friendlyName: "Fixture" })
  await client.verify.v2.services(verify.sid).verifications.create({
    to: "+15005550006",
    channel: "sms",
  })

  const original = globalThis.fetch
  process.env.RESEND_BASE_URL = local(fleet.urls.resend)
  globalThis.fetch = Object.assign(
    (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(init?.headers)
      headers.set("x-test-source", source)
      return original(input, { ...init, headers })
    },
    { preconnect: original.preconnect },
  )
  try {
    const { Resend } = await import("resend")
    const sent = await new Resend("re_test").emails.send({
      from: "App <app@example.com>",
      to: "user@example.com",
      subject: "Sign in",
      html: "<p>Your link</p>",
    })
    expect(sent.error).toBeNull()
    expect(sent.data?.id).toBeString()
  } finally {
    globalThis.fetch = original
    delete process.env.RESEND_BASE_URL
  }

  const inbox = async (service: string) =>
    (
      (await (
        await send(`${endpoint}/${fleet.id}/admin/${service}/outbox`, {
          headers: { authorization: `Bearer ${fleet.adminToken}` },
        })
      ).json()) as { messages: { kind?: string; to: string | string[]; code?: string }[] }
    ).messages
  const texts = await inbox("twilio")
  const code = texts.find((m) => m.kind === "verify")?.code
  expect(code).toBeString()
  const check = await client.verify.v2
    .services(verify.sid)
    .verificationChecks.create({ to: "+15005550006", code: String(code) })
  expect(check.status).toBe("approved")
  expect((await inbox("resend")).map((m) => m.to)).toEqual([["user@example.com"]])
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
}, 30_000)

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
  await mf.unsafeEvictDurableObject("fleet", "Budget", { name: "global" })
  expect((await admin(send, fleet, "status")).status).toBe(429)
  const cached = await next()
  expect(cached.status).toBe(429)
  expect(Number(cached.headers.get("retry-after"))).toBeGreaterThan(0)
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
    const limited = await read()
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0)
    expect(limited.headers.has("x-emulates-limit")).toBe(false)
  }
  // The gateway remembers the fleet's own denial, so lifting it behind the
  // isolate's back still answers 429 without spending shared admission.
  const budget = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: "global" })
  const before = await budget.exec("SELECT n FROM shares")
  await storage.exec("UPDATE fleet SET usage=json_set(usage, '$.calls', 0, '$.daily', 0)")
  expect((await read()).status).toBe(429)
  expect(await budget.exec("SELECT n FROM shares")).toEqual(before)
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
})

const inspect = (fleet: Fleet) => mf.unsafeGetDurableObjectStorage("fleet", "Fleet", object(fleet))
const rawFixture = gunzipSync(
  await readFile(join(import.meta.dir, "fixtures/hosted-v1.json.gz")),
).toString()
const fixtureKey = "sk_test_" + JSON.parse(rawFixture)["default/stripe"].format.split(".")[0]
const stripe = (fleet: Fleet, ns = "default", email?: string) =>
  send(`${fleet.urls.stripe}/v1/customers`, {
    headers: { authorization: "Bearer " + fixtureKey, [namespace]: ns },
    ...(email ? { method: "POST", body: new URLSearchParams({ email }) } : {}),
  })
const customers = async (fleet: Fleet, ns = "default") => {
  const response = await stripe(fleet, ns)
  expect(response.status).toBe(200)
  return ((await response.json()) as { data: { email: string }[] }).data.map((r) => r.email)
}
test("all public runtimes reopen the original production format and migrate independently", async () => {
  const fleet = await create(send)
  const sql = await inspect(fleet)
  const raw = rawFixture
  expect(createHash("sha256").update(raw.replaceAll("\r\n", "\n")).digest("hex")).toBe(
    "04688915efb47b653f32dd6390ea65db7677a0f20e8ed7fba60a197c6106a7ef",
  )
  const fixtures = JSON.parse(raw)
  // The anonymous Worker cannot mint a Turnstile token. Add one synthetic
  // unused token to a copy, with a frozen clock so the test never ages out.
  const turnstile = fixtures["default/turnstile"].namespaces.default
  turnstile.clock = { now: 1700000000000, frozen: true }
  turnstile.records.push({
    collection: "tokens",
    id: "example",
    seq: 1,
    value: {
      token: "example",
      siteKey: "mock_site",
      issuedAt: turnstile.clock.now,
      hostname: "example.invalid",
      action: "test",
      cdata: "",
      used: false,
    },
  })
  turnstile.sequences.push({ name: "tokens", kind: "collection", value: 1 })
  // Every service the original format shipped with. Services added later have no
  // production documents older than their current schema.
  const addedLater = new Set(["s3", "twilio", "tmdb", "youtube"])
  const original = Object.keys(fleet.urls).filter((s) => !addedLater.has(s))
  expect(Object.keys(fixtures).sort()).toEqual(original.map((s) => `default/${s}`).sort())
  await sql.exec(
    "CREATE TABLE emulates_fleet (name TEXT, part INTEGER, bytes BLOB, PRIMARY KEY (name, part))",
  )
  const sizes: Record<string, number> = {}
  for (const [key, doc] of Object.entries(fixtures)) {
    const text = JSON.stringify(doc)
    sizes[key] = new TextEncoder().encode(text).length
    await sql.exec("INSERT INTO emulates_fleet VALUES (?,0,CAST(? AS BLOB))", key, text)
  }
  await sql.exec(
    "UPDATE fleet SET usage=?",
    JSON.stringify({
      day: 0,
      daily: 0,
      minute: 0,
      calls: 0,
      writes: 6,
      namespaces: ["default"],
      sizes,
    }),
  )
  await evict(fleet)
  const reopened = new Set<string>()
  let readingBack = false
  const check = async (
    service: keyof Fleet["urls"],
    path: string,
    auth: string,
    body?: unknown,
  ) => {
    if (readingBack) reopened.add(service)
    const response = await send(fleet.urls[service] + path, {
      headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    })
    expect(response.status).toBe(200)
    return response.json()
  }
  expect(await customers(fleet)).toEqual(["stored@example.com"])
  expect(await check("resend", "/emails", "re_test")).toMatchObject({
    data: [{ subject: "Fixture" }],
  })
  expect(
    await check("slack", "/api/chat.update", "xoxb-test", {
      channel: "C123",
      ts: "1797225766.000001",
      text: "updated",
    }),
  ).toMatchObject({ ok: true, text: "updated" })
  const addRecord = (Name: string) =>
    check("airtable", "/v0/appMockBase/tblMockTable", "mock_airtable_token", {
      fields: { Name },
    }) as Promise<{ id: string; fields: { Name: string } }>
  const second = await addRecord("Second")
  expect(second.fields.Name).toBe("Second")
  expect(second.id).toBeString()
  expect(
    await check("expo-push", "/--/api/v2/push/getReceipts", "", { ids: ["ticketELmPmT9CSZmLhC"] }),
  ).toMatchObject({ data: { ticketELmPmT9CSZmLhC: { status: "ok" } } })
  expect(
    await check("turnstile", "/turnstile/v0/siteverify", "", {
      secret: "mock_secret",
      response: "invalid",
    }),
  ).toMatchObject({ success: false, "error-codes": ["invalid-input-response"] })
  expect((await stripe(fleet, "default", "new@example.com")).ok).toBe(true)
  await evict(fleet)
  expect((await customers(fleet)).sort()).toEqual(["new@example.com", "stored@example.com"])
  const [index] = await (await inspect(fleet)).exec("SELECT usage FROM fleet")
  const state = JSON.parse(String(index?.usage))
  expect(state.format).toBe("emulates.hosted-fleet/v1")
  expect(state.hashes["default/stripe"]).toMatch(/^[a-f0-9]{64}$/)
  expect(state.hashes["default/resend"]).toBeNull()
  expect(await check("resend", "/emails", "re_test")).toMatchObject({
    data: [{ subject: "Fixture" }],
  })
  const mail = (await check("resend", "/emails", "re_test", {
    from: "sender@example.com",
    to: ["user@example.com"],
    subject: "Second",
    text: "new",
  })) as { id: string }
  expect(mail.id).toBeString()
  expect(mail.id).not.toBe("52021279-6c6f-4794-875a-424aa83567b9")
  const push = (await check("expo-push", "/--/api/v2/push/send", "", [
    { to: "ExpoPushToken[fixture]" },
  ])) as { data: [{ id: string }] }
  const ticket = push.data[0].id
  expect(ticket).toBeString()
  expect(ticket).not.toBe("ticketELmPmT9CSZmLhC")
  const verify = () =>
    check("turnstile", "/turnstile/v0/siteverify", "", {
      secret: "mock_secret",
      response: "example",
    })
  expect(await verify()).toMatchObject({ success: true, hostname: "example.invalid" })
  await evict(fleet)
  const saved = await inspect(fleet)
  const rows = await saved.exec(
    "SELECT name,CAST(bytes AS TEXT) AS doc FROM emulates_fleet ORDER BY name,part",
  )
  expect(rows).toHaveLength(original.length)
  for (const row of rows) {
    const key = String(row.name)
    const document = JSON.parse(String(row.doc))
    const snapshot = document.namespaces.default
    if (process.env.EMULATES_LEGACY_READER)
      await verifyRollback(process.env.EMULATES_LEGACY_READER, snapshot.service, String(row.doc))
    expect(snapshot).toMatchObject({
      schemaVersion: 1,
      service: key.split("/")[1],
      format: "emulates.snapshot/v1",
    })
    const old = fixtures[key].namespaces.default
    expect(Object.keys(document).sort()).toEqual(Object.keys(fixtures[key]).sort())
    expect(Object.keys(snapshot).sort()).toEqual([...Object.keys(old), "schemaVersion"].sort())
    for (const seq of old.sequences) {
      const counter = snapshot.sequences.find(
        (item: typeof seq) => item.kind === seq.kind && item.name === seq.name,
      )
      expect(counter.value).toBeGreaterThanOrEqual(seq.value)
    }
    for (const item of old.records)
      expect(
        snapshot.records.some(
          (r: typeof item) => r.id === item.id && r.collection === item.collection,
        ),
      ).toBe(true)
  }
  readingBack = true
  const list = (await check("stripe", "/v1/customers", fixtureKey)) as {
    data: { id: string }[]
  }
  expect(list.data.map((c) => c.id)).toContain("cus_BmadFzL8TqrFiP")
  expect(new Set(list.data.map((c) => c.id)).size).toBe(2)
  expect(await check("resend", `/emails/${mail.id}`, "re_test")).toMatchObject({
    id: mail.id,
    subject: "Second",
  })
  expect(
    await check("expo-push", "/--/api/v2/push/getReceipts", "", {
      ids: [ticket, "ticketELmPmT9CSZmLhC"],
    }),
  ).toMatchObject({ data: { [ticket]: { status: "ok" }, ticketELmPmT9CSZmLhC: { status: "ok" } } })
  expect(await verify()).toMatchObject({ success: false, "error-codes": ["timeout-or-duplicate"] })
  // Airtable v1 default fixture lacked data.records:read; legacy read compatibility keeps ListRecords working.
  const listedRecords = (await check(
    "airtable",
    "/v0/appMockBase/tblMockTable",
    "mock_airtable_token",
  )) as {
    records: { id: string; fields: { Name?: string } }[]
  }
  expect(listedRecords.records.map((r) => r.id)).toContain("recdC1KCEKyFFHSiz")
  expect(listedRecords.records.map((r) => r.id)).toContain(second.id)
  const third = await addRecord("Third")
  expect(third.fields.Name).toBe("Third")
  expect(new Set(["recdC1KCEKyFFHSiz", second.id, third.id]).size).toBe(3)
  const [table] = await saved.exec(
    "SELECT CAST(bytes AS TEXT) AS doc FROM emulates_fleet WHERE name='default/airtable'",
  )
  const records = JSON.parse(String(table?.doc)).namespaces.default.records
  for (const [id, Name] of [
    ["recdC1KCEKyFFHSiz", "Fixture"],
    [second.id, "Second"],
    [third.id, "Third"],
  ])
    expect(records).toContainEqual(
      expect.objectContaining({ id, value: expect.objectContaining({ fields: { Name } }) }),
    )
  expect(
    await check("slack", "/api/reactions.get", "xoxb-test", {
      channel: "C123",
      timestamp: "1797225766.000001",
    }),
  ).toMatchObject({ ok: true, message: { ts: "1797225766.000001", text: "updated" } })
  expect([...reopened].sort()).toEqual(original.sort())
}, 30000)

test("missing and altered snapshots cannot be silently overwritten or poison other namespaces", async () => {
  const fleet = await create(send)
  for (const ns of ["missing", "altered", "unverified", "other"])
    expect((await stripe(fleet, ns, "first@example.com")).status).toBe(200)
  const sql = await inspect(fleet)
  await sql.exec("DELETE FROM emulates_fleet WHERE name='missing/stripe'")
  await sql.exec("UPDATE fleet SET usage=json_remove(usage,'$.hashes.unverified/stripe')")
  await sql.exec(
    "UPDATE emulates_fleet SET bytes=CAST(replace(CAST(bytes AS TEXT),'first@example.com','other@example.com') AS BLOB) WHERE name='altered/stripe'",
  )
  await evict(fleet)
  for (const ns of ["missing", "altered", "unverified"]) {
    expect((await stripe(fleet, ns)).status).toBe(503)
    expect((await stripe(fleet, ns, "next@example.com")).status).toBe(503)
    expect((await admin(send, fleet, "reset", ns)).ok).toBe(true)
    expect(await customers(fleet, ns)).toEqual([])
  }
  expect(await customers(fleet, "other")).toEqual(["first@example.com"])
})

test("future fleet metadata is preserved and only the owner can discard it", async () => {
  const fleet = await create(send)
  const sql = await inspect(fleet)
  await sql.exec("UPDATE fleet SET usage=json_set(usage,'$.format','future')")
  expect((await stripe(fleet)).status).toBe(503)
  expect((await admin(send, fleet, "reset")).status).toBe(503)
  expect((await admin(send, { ...fleet, adminToken: "wrong" }, "delete")).status).toBe(401)
  expect((await admin(send, fleet, "delete")).status).toBe(200)
})

test("a failed metadata write rolls the snapshot back and drops speculative memory", async () => {
  const fleet = await create(send)
  expect((await stripe(fleet, "default", "before@example.com")).ok).toBe(true)
  const sql = await inspect(fleet)
  await sql.exec(
    "CREATE TRIGGER fail_save BEFORE UPDATE ON fleet BEGIN SELECT RAISE(ABORT, 'fixture'); END",
  )
  expect((await stripe(fleet, "default", "failed@example.com")).status).toBe(503)
  await (await inspect(fleet)).exec("DROP TRIGGER fail_save")
  expect(await customers(fleet)).toEqual(["before@example.com"])
  await evict(fleet)
  expect(await customers(fleet)).toEqual(["before@example.com"])
  expect((await admin(send, fleet, "status")).ok).toBe(true)
})

test("concurrent writes survive LRU pressure and eviction without crossing namespaces", async () => {
  const fleet = await create(send)
  const responses = await Promise.all(
    Array.from({ length: 24 }, (_, i) => stripe(fleet, `test-${i % 6}`, `${i}@example.com`)),
  )
  expect(responses.every((r) => r.status === 200)).toBe(true)
  await evict(fleet)
  for (let ns = 0; ns < 6; ns++)
    expect((await customers(fleet, `test-${ns}`)).sort()).toEqual(
      [0, 6, 12, 18].map((n) => `${n + ns}@example.com`).sort(),
    )
  expect(await (await admin(send, fleet, "status")).json()).toMatchObject({
    writes: 24,
    namespaces: 6,
  })
}, 30000)

test("cold and warm reads leave a multi-part service document untouched", async () => {
  const fleet = await create(send)
  const headers = { authorization: "Bearer re_test", "content-type": "application/json" }
  const url = `${fleet.urls.resend}/emails`
  const result = await send(url, {
    headers,
    method: "POST",
    body: JSON.stringify({
      from: "sender@example.com",
      to: ["user@example.com"],
      subject: "Chunked",
      text: "x".repeat(180000),
    }),
  })
  expect(result.status).toBe(200)
  const sql = await inspect(fleet)
  expect(await sql.exec("SELECT part FROM emulates_fleet ORDER BY part")).toEqual([
    { part: 0 },
    { part: 1 },
  ])
  for (const op of ["INSERT", "UPDATE", "DELETE"])
    await sql.exec(
      `CREATE TRIGGER refuse_${op} BEFORE ${op} ON emulates_fleet BEGIN SELECT RAISE(ABORT, 'read rewrote snapshot'); END`,
    )
  await evict(fleet)
  for (let i = 0; i < 2; i++) {
    const response = await send(url, { headers })
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ data: [{ subject: "Chunked" }] })
  }
})

test("even correctly checksummed documents must match the service and schema", async () => {
  const fleet = await create(send)
  expect((await stripe(fleet, "default", "fixture@example.com")).ok).toBe(true)
  const sql = await inspect(fleet)
  const [row] = await sql.exec("SELECT CAST(bytes AS TEXT) AS doc FROM emulates_fleet")
  const doc = JSON.parse(String(row?.doc))
  doc.namespaces.default.service = "resend"
  const encoded = JSON.stringify(doc)
  await sql.exec("UPDATE emulates_fleet SET bytes=CAST(? AS BLOB)", encoded)
  await sql.exec(
    "UPDATE fleet SET usage=json_set(usage,'$.hashes.default/stripe',?,'$.sizes.default/stripe',?)",
    createHash("sha256").update(encoded).digest("hex"),
    Buffer.byteLength(encoded),
  )
  await evict(fleet)
  expect((await stripe(fleet)).status).toBe(503)
  expect((await admin(send, fleet, "reset")).ok).toBe(true)
  expect(await customers(fleet)).toEqual([])
})

test("migration failure leaves the exact old bytes and index retryable across eviction", async () => {
  const fleet = await create(send)
  expect((await stripe(fleet, "default", "original@example.com")).ok).toBe(true)
  const sql = await inspect(fleet)
  const [entry] = await sql.exec("SELECT CAST(bytes AS TEXT) AS doc FROM emulates_fleet")
  const document = JSON.parse(String(entry?.doc))
  delete document.namespaces.default.schemaVersion
  const legacy = JSON.stringify(document)
  await sql.exec("UPDATE emulates_fleet SET bytes=CAST(? AS BLOB)", legacy)
  await sql.exec(
    "UPDATE fleet SET usage=json_set(json_remove(usage,'$.format','$.hashes'),'$.sizes.default/stripe',?)",
    Buffer.byteLength(legacy),
  )
  const before = await sql.exec("SELECT usage FROM fleet")
  await sql.exec(
    "CREATE TRIGGER reject_migration BEFORE UPDATE ON fleet BEGIN SELECT RAISE(ABORT,'busy'); END",
  )
  await evict(fleet)
  expect((await stripe(fleet, "default", "new@example.com")).status).toBe(503)
  await evict(fleet)
  const retry = await inspect(fleet)
  expect(await retry.exec("SELECT usage FROM fleet")).toEqual(before)
  expect(await retry.exec("SELECT CAST(bytes AS TEXT) AS doc FROM emulates_fleet")).toEqual([
    { doc: legacy },
  ])
  await retry.exec("DROP TRIGGER reject_migration")
  expect((await stripe(fleet, "default", "new@example.com")).ok).toBe(true)
  await evict(fleet)
  expect((await customers(fleet)).sort()).toEqual(["new@example.com", "original@example.com"])
  const [status] = await (await inspect(fleet)).exec("SELECT usage FROM fleet")
  expect(JSON.parse(String(status?.usage)).writes).toBe(2)
})

test("future schemas and stale digests from mixed deployments fail only one partition", async () => {
  const fleet = await create(send)
  expect((await stripe(fleet, "default", "before@example.com")).ok).toBe(true)
  const sql = await inspect(fleet)
  const [row] = await sql.exec("SELECT CAST(bytes AS TEXT) AS doc FROM emulates_fleet")
  const doc = JSON.parse(String(row?.doc))
  for (const version of [2, "1", null, 0, 1.5, undefined]) {
    doc.namespaces.default.schemaVersion = version
    const text = JSON.stringify(doc)
    const db = await inspect(fleet)
    await db.exec(
      "UPDATE emulates_fleet SET bytes=CAST(? AS BLOB) WHERE name='default/stripe'",
      text,
    )
    // Unversioned rollback writers can update the length but leave the old digest.
    if (version === undefined)
      await db.exec(
        "UPDATE fleet SET usage=json_set(usage,'$.sizes.default/stripe',?)",
        Buffer.byteLength(text),
      )
    else
      await db.exec(
        "UPDATE fleet SET usage=json_set(usage,'$.sizes.default/stripe',?,'$.hashes.default/stripe',?)",
        Buffer.byteLength(text),
        createHash("sha256").update(text).digest("hex"),
      )
    await evict(fleet)
    expect((await stripe(fleet, "default", "rejected@example.com")).status).toBe(503)
    expect((await stripe(fleet, "other")).status).toBe(200)
    expect(
      (await send(`${fleet.urls.resend}/emails`, { headers: { authorization: "Bearer re_test" } }))
        .status,
    ).toBe(200)
    expect(
      await (await inspect(fleet)).exec(
        "SELECT CAST(bytes AS TEXT) AS doc FROM emulates_fleet WHERE name='default/stripe'",
      ),
    ).toEqual([{ doc: text }])
  }
}, 30000)

test("TCP reservations isolate HTTP and other shards, persist before use and reset on UTC rollover", async () => {
  const fleet = await create(send)
  const shard = "tcp-a"
  const admit = (path: string, name = shard) =>
    send(api + path, { headers: { "x-test-budget": name } })
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: shard })
  const restart = () => mf.unsafeEvictDurableObject("fleet", "Budget", { name: shard })
  for (let i = 0; i < 16; i++) expect((await admit("/tcp")).status).toBe(204)
  for (let i = 0; i < 4; i++) expect((await admit("/seconds/15")).status).toBe(204)
  const read = async () => (await storage.exec("SELECT calls,seconds FROM tcp"))[0]
  expect(await read()).toMatchObject({ calls: 16, seconds: 60 })
  await storage.exec("UPDATE tcp SET calls=?,seconds=?", TCP_CALLS - 1, TCP_SECONDS - 5)
  await restart()
  const race = await Promise.all([admit("/tcp"), admit("/tcp")])
  expect(race.map((r) => r.status).sort()).toEqual([204, 429])
  expect((await admit("/seconds/15")).status).toBe(429)
  expect((await admit("/seconds/5")).status).toBe(204)
  expect(await read()).toMatchObject({ calls: TCP_CALLS, seconds: TCP_SECONDS })
  await restart()
  const denied = await admit("/seconds/5")
  expect(denied.status).toBe(429)
  expect(Number(denied.headers.get("retry-after"))).toBeGreaterThan(0)
  expect((await admit("/tcp")).status).toBe(429)
  expect((await admit("/tcp", "tcp-b")).status).toBe(204)
  expect((await admin(send, fleet, "status")).status).toBe(200)
  await storage.exec("UPDATE tcp SET day=day-1")
  await restart()
  expect((await admit("/tcp")).status).toBe(204)
  expect(await read()).toMatchObject({ calls: 16, seconds: 0 })
  await restart()
  expect((await admit("/tcp")).status).toBe(204)
  expect(await read()).toMatchObject({ calls: 32, seconds: 0 })
})

test("HTTP credits bound writes and cannot be reissued after eviction", async () => {
  const fleet = await create(send)
  const budget = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: "global" })
  const status = () => admin(send, fleet, "status")
  for (let i = 0; i < 16; i++) {
    expect((await status()).status).toBe(200)
    expect(await budget.exec("SELECT calls FROM quota")).toEqual([{ calls: 17 }])
  }
  await budget.exec("UPDATE quota SET calls=29998")
  expect((await status()).status).toBe(200)
  expect(await budget.exec("SELECT calls FROM quota")).toEqual([{ calls: 30000 }])
  await mf.unsafeEvictDurableObject("fleet", "Budget", { name: "global" })
  expect((await status()).status).toBe(429)
})

test("account spending reduces admissions, preserves cleanup and never increases ceilings", async () => {
  const measure = (balance: number | null) =>
    calculate(
      {
        success: true,
        result: ["workers", "durable_objects"].map((product_id, i) => ({
          product_id,
          enabled: true,
          action: "usage_block",
          threshold_cents: 100,
          current_state: { balance_cents: i ? balance : 0, status: "below_limit" },
        })),
      },
      2500,
      900,
      {},
      Date.UTC(2026, 11, 15),
    )?.percent
  expect([null, 0, 49, 50, 75, 90, 101].map(measure)).toEqual([undefined, 100, 100, 100, 25, 10, 0])
  const change = (percent: number, auth = credential) =>
    send(`${api}/v1/allowance`, {
      method: "POST",
      headers: { "x-allowance": String(percent), authorization: `Bearer ${auth}` },
      body: JSON.stringify({
        updated: frozen,
        goal: 30000,
        base: 2500,
        ceiling: 2500,
        fixed: 900,
        lag: 0,
        product: percent === 10 ? 9000 : 0,
        metered: 0,
      }),
    })
  const fleet = await create(send)
  expect((await change(10, "invalid")).status).toBe(403)
  expect((await change(200)).status).toBe(403)
  expect((await change(10)).status).toBe(204)
  const budget = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: "global" })
  await budget.exec("UPDATE quota SET calls=3000")
  await mf.unsafeEvictDurableObject("fleet", "Budget", { name: "global" })
  expect((await send(endpoint, { method: "POST" })).status).toBe(429)
  expect((await admin(send, fleet, "status")).status).toBe(200)
  const shard = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: "tcp-f" })
  expect(await shard.exec("SELECT percent FROM allowance")).toEqual([{ percent: 10 }])
  expect((await change(100)).status).toBe(204)
  expect((await send(endpoint, { method: "POST" })).status).toBe(201)
  expect(await shard.exec("SELECT percent FROM allowance")).toEqual([{ percent: 100 }])
})

test("stateless signed grants allocate on first use, reject forgery and cannot resurrect", async () => {
  const signed: Send = (url, init) => {
    const headers = new Headers(init?.headers)
    headers.set("x-test-signed", "1")
    return send(url, { ...init, headers })
  }
  const first = await create(signed)
  expect(first.id.length).toBe(64)
  const scope = { name: `signed-${object(first).name}` }
  const store = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", scope)
  const tables = () => store.exec("select name from sqlite_master where name='fleet'")
  expect(await tables()).toHaveLength(0)
  expect((await admin(signed, first, "status")).status).toBe(200)
  expect(await tables()).toHaveLength(0)
  // A sign-in origin holds only the fleet's hash, so it cannot start the fleet: it says how.
  const discover = (base: string) =>
    fetch(`${origin}/.well-known/openid-configuration`, {
      headers: {
        "x-test-host": new URL(base).host,
        "x-test-source": "192.0.2.1",
        "x-test-signed": "1",
      },
    })
  const discovery = () => discover(first.origins.google)
  const before = await discovery()
  expect(before.status).toBe(404)
  expect(((await before.json()) as { error: string }).error).toContain("nothing has used it yet")
  expect(await tables()).toHaveLength(0)
  const read = (url: string) =>
    signed(`${url}/emails`, { headers: { authorization: "Bearer re_test" } })
  const forged = first.id.slice(0, -1) + (first.id.endsWith("0") ? "1" : "0")
  expect((await read(first.urls.resend.replace(first.id, forged))).status).toBe(404)
  expect(
    (await read(first.urls.resend.replace(first.id, new URL(first.databaseUrl ?? "").password)))
      .status,
  ).toBe(404)
  const both = await Promise.all([read(first.urls.resend), read(first.urls.resend)])
  expect(both.map((r) => r.status)).toEqual([200, 200])
  expect(await tables()).toHaveLength(1)
  // Activating on the API host immediately clears the origin's negative cache.
  const firstDiscovery = await discovery()
  expect(firstDiscovery.status).toBe(200)
  expect(((await firstDiscovery.json()) as { issuer: string }).issuer).toBe(first.origins.google)
  const used = await create(signed)
  expect((await read(used.urls.resend)).status).toBe(200)
  const issuer = await discover(used.origins.google)
  expect(((await issuer.json()) as { issuer: string }).issuer).toBe(used.origins.google)
  expect((await admin(signed, first, "delete")).status).toBe(200)
  await mf.unsafeEvictDurableObject("fleet", "Fleet", scope)
  expect((await read(first.urls.resend)).status).toBe(404)
  const unused = await create(signed)
  expect((await admin(signed, unused, "delete")).status).toBe(200)
  expect((await read(unused.urls.resend)).status).toBe(404)
})

test("cold R2 archives restore once, reject corruption, retry and expire", async () => {
  const fleet = await create(send)
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", object(fleet))
  const bucket = await mf.getR2Bucket("FLEET_ARCHIVE", "fleet")
  const cold = async (days: number) => {
    await storage.exec("UPDATE fleet SET usedAt=?", Date.now() - days * 86400000)
    expect(
      (await send(`${api}/alarm`, { headers: { "x-test-alarm": object(fleet).name } })).ok,
    ).toBe(true)
    await evict(fleet)
  }
  const url = `${fleet.urls.stripe}/v1/customers`
  const headers = { authorization: "Bearer sk_test_emulates" }
  const write = await send(url, { method: "POST", headers })
  expect(write.ok).toBe(true)
  const { id } = (await write.json()) as { id: string }
  await cold(3)
  const archived = await bucket.list()
  expect(archived.objects).toHaveLength(1)
  const key = archived.objects[0]?.key ?? ""
  const data = await (await bucket.get(key))?.arrayBuffer()
  if (!data) throw Error("Missing archive")
  expect(await storage.exec("SELECT name FROM sqlite_master WHERE name='emulates_fleet'")).toEqual(
    [],
  )
  await bucket.put(key, "corrupt")
  const get = () => send(`${url}/${id}`, { headers })
  expect((await get()).status).toBe(503)
  await bucket.put(key, data)
  const both = await Promise.all([get(), get()])
  for (const response of both) expect(((await response.json()) as { id: string }).id).toBe(id)
  // Re-eviction after a read must not produce another billable PUT.
  const version = (await bucket.head(key))?.version
  expect(version).toBeDefined()
  await cold(3)
  expect((await bucket.head(key))?.version).toBe(version)
  expect((await bucket.list()).objects).toHaveLength(1)
  await cold(8)
  expect((await bucket.list()).objects).toHaveLength(0)
  expect((await get()).status).toBe(404)
}, 30000)

test("public budget matches enforcement through pressure, pause and recovery", async () => {
  const signed: Send = (url, init) =>
    send(url, { ...init, headers: { "x-test-signed": "1", ...init?.headers } })
  const first = await create(signed)
  const later = await create(signed)
  const use = (fleet = first) =>
    signed(`${fleet.urls.resend}/emails`, { headers: { authorization: "Bearer re_test" } })
  expect((await use()).status).toBe(200)
  const now = frozen - 2000
  const push = (percent: number, spent: number, offset: number, gbSeconds?: number) =>
    send(`${api}/v1/allowance`, {
      method: "POST",
      headers: { "x-allowance": String(percent), authorization: `Bearer ${credential}` },
      body: JSON.stringify({
        updated: now + offset,
        goal: 30000,
        base: 2500,
        ceiling: 2500,
        fixed: 900,
        lag: 0,
        product: 0,
        metered: 0,
        verified: { spent, asOf: now, donor: "private", gbSeconds },
      }),
    })
  const view = async () =>
    (await (await send(`${api}/v1/transparency`)).json()) as {
      percent: number
      estimated: number
      httpLimit: number
    }
  const outage = (checked: number, workers = "no_current_period") =>
    send(`${api}/v1/allowance`, {
      method: "POST",
      headers: { "x-allowance": "unavailable", authorization: `Bearer ${credential}` },
      body: JSON.stringify({
        checked,
        workers,
        durable_objects: "no_current_period",
        fixed: 900,
        ceiling: 2500,
        secretField: "private",
        support: {
          login: "fixture",
          at: checked,
          count: 1,
          gifts: 200,
          monthly: 500,
          email: "private",
        },
      }),
    })
  expect((await outage(now, "unexpected")).status).toBe(400)
  expect((await outage(now)).status).toBe(204)
  expect(await view()).toMatchObject({ percent: 100, billing: { checked: now } })
  const initial = await view()
  expect(initial).not.toHaveProperty("updated")
  expect(initial).toMatchObject({ support: { gifts: 200, monthly: 500 } })
  expect(initial).not.toHaveProperty("billing.support")
  expect(JSON.stringify(initial)).not.toContain("private")
  expect((await push(100, 2500, 0)).status).toBe(400)
  expect((await push(25, 1875, 1)).status).toBe(204)
  const current = await view()
  expect(current.percent).toBe(25)
  expect(current.httpLimit).toBe(7500)
  expect(current).not.toHaveProperty("billing")
  expect((await outage(now + 2)).status).toBe(204)
  const retained = await view()
  expect(retained).toMatchObject({ percent: 25, updated: now + 1, billing: { checked: now + 2 } })
  expect(JSON.stringify(retained)).not.toContain("private")
  expect(JSON.stringify(current)).not.toContain("private")
  const short = await signed(endpoint, { method: "POST" })
  expect(await short.json()).toMatchObject({ retentionDays: 3 })
  expect((await push(10, 2250, 2)).status).toBe(204)
  expect(await view()).not.toHaveProperty("billing")
  expect((await signed(endpoint, { method: "POST" })).status).toBe(429)
  expect((await use()).status).toBe(200)
  await Promise.all([push(25, 1875, 3), push(0, 2500, 4)])
  expect((await view()).percent).toBe(0)
  expect((await use()).status).toBe(429)
  expect((await admin(signed, first, "delete")).status).toBe(200)
  expect((await push(100, 1000, 5)).status).toBe(204)
  expect((await view()).percent).toBe(100)
  // The pause closed this gateway for a minute. The new allowance reopens it at once.
  expect((await use(later)).status).toBe(200)
  expect((await push(0, 1000, 6, 360000)).status).toBe(204)
  const reports = await Promise.all(Array.from({ length: 16 }, view))
  for (const snapshot of reports) expect(snapshot).toMatchObject({ percent: 0, durationPerDay: 0 })
  expect((await signed(endpoint, { method: "POST" })).status).toBe(429)
})

test("a usage cap applies at once and cannot outrank the spend report", async () => {
  const now = frozen - 2000
  const publish = () =>
    send(`${api}/v1/allowance`, {
      method: "POST",
      headers: { "x-allowance": "100", authorization: `Bearer ${credential}` },
      body: JSON.stringify({
        updated: now,
        goal: 30000,
        base: 2500,
        ceiling: 2500,
        fixed: 900,
        lag: 0,
        product: 0,
        metered: 0,
        verified: { spent: 0, asOf: now },
        support: {
          login: "fixture",
          at: now,
          count: 2,
          monthly: 600,
          gifts: 0,
          sponsors: [
            { login: "octocat", monthly: 500, email: "hidden@example.com" },
            { login: "ghost", monthly: 100, gift: true },
          ],
        },
      }),
    })
  const view = async () =>
    (await (await send(`${api}/v1/transparency`)).json()) as {
      percent: number
      usage?: number
      httpLimit: number
      support?: { sponsors?: { login: string; monthly: number; gift?: true }[] }
    }
  const cap = (usage: number | null, header: string) =>
    send(`${api}/v1/allowance`, {
      method: "POST",
      headers: { "x-allowance": header, authorization: `Bearer ${credential}` },
      body: JSON.stringify({ usage }),
    })
  expect((await publish()).status).toBe(204)
  const current = await view()
  expect(current.percent).toBe(100)
  expect(current.support?.sponsors).toEqual([
    { login: "octocat", monthly: 500 },
    { login: "ghost", monthly: 100, gift: true },
  ])
  expect(JSON.stringify(current)).not.toContain("hidden@example.com")
  expect((await cap(25, "25")).status).toBe(204)
  expect(await view()).toMatchObject({ percent: 25, usage: 25, httpLimit: 7500 })
  expect((await publish()).status).toBe(204)
  expect(await view()).toMatchObject({ percent: 25, usage: 25 })
  expect((await cap(7, "7")).status).toBe(403)
  expect((await cap(25, "10")).status).toBe(400)
  expect((await cap(null, "clear")).status).toBe(204)
  const cleared = await view()
  expect(cleared).toMatchObject({ percent: 100 })
  expect(cleared).not.toHaveProperty("usage")
})

test("webhook invalidation cannot disclose donor fields or change admission", async () => {
  const body = JSON.stringify({
    action: "edited",
    sponsorship: { sponsorable: { login: "fixture" }, sponsor: { login: "hidden" } },
  })
  const signature = createHmac("sha256", webhookKey).update(body).digest("hex")
  const post = (content: string) =>
    send(`${api}/v1/sponsors`, {
      method: "POST",
      body: content,
      headers: { "x-github-event": "sponsorship", "x-hub-signature-256": `sha256=${signature}` },
    })
  expect((await post(`${body} `)).status).toBe(403)
  for (let i = 0; i < 2; i++) expect((await post(body)).status).toBe(202)
  const view = await (await send(`${api}/v1/transparency`)).json()
  expect(view).toMatchObject({ dirty: frozen, percent: 100, login: "fixture" })
  expect(JSON.stringify(view)).not.toContain("hidden")
})

test("archive reservations survive eviction, contention and UTC rollover", async () => {
  const name = "tcp-e"
  const reserve = () => send(`${api}/archive`, { headers: { "x-test-budget": name } })
  const reset = () => mf.unsafeEvictDurableObject("fleet", "Budget", { name })
  expect((await reserve()).status).toBe(204)
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name })
  await storage.exec("UPDATE uploads SET n=?", EXTENDED.uploads - 15)
  await reset()
  const race = await Promise.all(Array.from({ length: 20 }, reserve))
  expect(race.filter((r) => r.status === 204)).toHaveLength(15)
  expect(race.filter((r) => r.status === 429)).toHaveLength(5)
  await reset()
  expect((await reserve()).status).toBe(429)
  await storage.exec("UPDATE uploads SET day=day-1")
  await reset()
  expect((await reserve()).status).toBe(204)
})

test("a cold mutation preserves siblings, respects cooldown and reset removes the old object", async () => {
  const fleet = await create(send)
  const scope = object(fleet)
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", scope)
  const bucket = await mf.getR2Bucket("FLEET_ARCHIVE", "fleet")
  const url = `${fleet.urls.stripe}/v1/customers`
  const headers = (ns: string) => ({ authorization: "Bearer " + fixtureKey, [namespace]: ns })
  const createCustomer = async (ns: string) => {
    const response = await send(url, { method: "POST", headers: headers(ns) })
    expect(response.status).toBe(200)
    return ((await response.json()) as { id: string }).id
  }
  const get = (ns: string, id: string) => send(`${url}/${id}`, { headers: headers(ns) })
  const alarm = async () => {
    await storage.exec("UPDATE fleet SET usedAt=?", frozen - 7200000)
    expect((await send(`${api}/alarm`, { headers: { "x-test-alarm": scope.name } })).ok).toBe(true)
    await evict(fleet)
  }
  const a = await createCustomer("one")
  const b = await createCustomer("two")
  await alarm()
  const copy = (await bucket.list()).objects[0]
  if (!copy) throw Error("Missing archive")
  expect((await get("one", a)).status).toBe(200)
  expect(
    await storage.exec("SELECT name FROM sqlite_master WHERE name='emulates_fleet'"),
  ).toHaveLength(0)
  const c = await createCustomer("one")
  await alarm()
  expect((await bucket.head(copy.key))?.version).toBe(copy.version)
  expect((await get("one", c)).status).toBe(200)
  expect((await get("two", b)).status).toBe(200)
  expect((await admin(send, fleet, "reset", "one")).status).toBe(200)
  await evict(fleet)
  expect((await bucket.list()).objects).toHaveLength(0)
  expect((await get("one", a)).status).toBe(404)
  expect((await get("two", b)).status).toBe(200)
}, 30000)

test("extended first-use quota never blocks an existing signed fleet", async () => {
  const signed: Send = (url, init) =>
    send(url, {
      ...init,
      headers: { ...init?.headers, "x-test-signed": "1", "x-test-extended": "1" },
    })
  const first = await create(signed)
  const list = (fleet: Fleet) =>
    signed(`${fleet.urls.resend}/emails`, { headers: { authorization: "Bearer re_test" } })
  expect(first).toMatchObject({ retentionDays: 45 })
  expect((await list(first)).status).toBe(200)
  for (const suffix of "0123456789abcdef") {
    const name = `tcp-${suffix}`
    const setup = await send(`${api}/activate`, { headers: { "x-test-budget": name } })
    expect(setup.status).toBe(204)
    const db = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name })
    await db.exec("UPDATE activations SET n=?", EXTENDED.activations)
    await mf.unsafeEvictDurableObject("fleet", "Budget", { name })
  }
  const second = await create(signed)
  expect((await list(second)).status).toBe(429)
  expect((await list(first)).status).toBe(200)
  expect((await admin(signed, first, "delete")).status).toBe(200)
}, 30000)

const day = Math.floor(frozen / 86_400_000)
// The same derivation as src/source.ts, recomputed independently.
const shareKey = (source: string, key?: string) => {
  const data = `source-v1/${day}/${source}`
  const digest = key
    ? createHmac("sha256", key).update(data).digest()
    : createHash("sha256").update(data).digest()
  return digest.subarray(0, 8).toString("hex")
}

test("one source cannot drain the shared HTTP pool, and other sources keep working", async () => {
  const fleet = await create(send)
  const budget = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: "global" })
  const key = `http/${shareKey("192.0.2.1")}`
  const read = (source = "192.0.2.1") =>
    send(`${fleet.urls.resend}/emails`, {
      headers: { authorization: "Bearer re_test", "x-test-source": source },
    })
  expect((await read()).status).toBe(200)
  expect((await budget.exec("SELECT key FROM shares")).map((r) => r.key)).toContain(key)
  await budget.exec("UPDATE shares SET n=2999 WHERE key=?", key)
  await mf.unsafeEvictDurableObject("fleet", "Budget", { name: "global" })
  expect((await read()).status).toBe(200)
  const spent = await read()
  expect(spent.status).toBe(429)
  expect(Number(spent.headers.get("retry-after"))).toBeGreaterThan(0)
  // The isolate remembers the spent share without asking the Budget again.
  await budget.exec("UPDATE shares SET n=0 WHERE key=?", key)
  expect((await read()).status).toBe(429)
  // The fleet, the pool and owner cleanup stay available.
  expect((await read("192.0.2.2")).status).toBe(200)
  expect((await read("2001:db8:1:2::9")).status).toBe(200)
  expect((await admin(send, fleet, "status")).status).toBe(200)
  const quota = (await budget.exec("SELECT calls FROM quota"))[0] as { calls: number }
  expect(quota.calls).toBeLessThan(100)
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
})

test("an IPv6 /48 is one source, and edge limits reject floods before any object", async () => {
  const fleet = await create(send)
  const budget = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: "global" })
  const read = (source: string) =>
    send(`${fleet.urls.resend}/emails`, {
      headers: { authorization: "Bearer re_test", "x-test-source": source },
    })
  for (const source of ["2001:db8:5::1", "2001:0db8:0005:ffff::2", "2001:db8:5:1:2:3:4:5"])
    expect((await read(source)).status).toBe(200)
  const keys = (await budget.exec("SELECT key FROM shares")).map((r) => r.key)
  expect(keys).toContain(`http/${shareKey("2001:0db8:0005::/48")}`)
  expect(keys).not.toContain(`http/${shareKey("2001:db8:5::1")}`)
  const before = await budget.exec("SELECT n FROM shares")
  const tight = (source: string) =>
    send(`${api}/healthz`, { headers: { "x-test-tight": "1", "x-test-source": source } })
  const statuses = []
  for (let i = 0; i < 5; i++) statuses.push((await tight("192.0.2.9")).status)
  expect(statuses.slice(0, 3)).toEqual([200, 200, 200])
  const limited = await tight("192.0.2.9")
  expect(limited.status).toBe(429)
  expect(limited.headers.get("retry-after")).toBe("60")
  expect((await tight("192.0.2.10")).status).toBe(200)
  expect(await budget.exec("SELECT n FROM shares")).toEqual(before)
})

const tcp = (key: string, source: string, client?: string) =>
  send(`${api}/v1/postgres`, {
    headers: {
      "x-test-signed": "1",
      "x-test-tcp": "1",
      "x-test-source": source,
      "x-emulates-fleet": key,
      ...(client ? { "x-emulates-client": client } : {}),
    },
  }).then((r) => r.json() as Promise<{ status: number; retry: string | null }>)
const shards = async () => {
  const rows: Record<string, unknown>[] = []
  for (const digit of "0123456789abcdef") {
    const shard = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", {
      name: `tcp-${digit}`,
    })
    const tables = await shard.exec("SELECT name FROM sqlite_master WHERE name='tcp'")
    if (tables.length) rows.push(...(await shard.exec("SELECT calls FROM tcp")))
  }
  return rows
}

test("guessed TCP keys never spend shared admission, real unsigned fleets still connect", async () => {
  // Create the unsigned fleet first: the shim's signed mode persists in the isolate.
  const legacy = await create(send)
  const password = object(legacy).name
  for (let i = 0; i < 4; i++) {
    const guess = createHash("sha256").update(`guess-${i}`).digest("hex")
    expect((await tcp(guess, "192.0.2.1")).status).toBe(404)
    expect((await tcp(guess, relay, "192.0.2.1")).status).toBe(404)
  }
  expect(await shards()).toEqual([])
  // Unsigned keys only travel through the relay, whose connection rate bounds guessing.
  expect((await tcp(password, "192.0.2.1")).status).toBe(404)
  expect((await tcp(password, relay, "192.0.2.1")).status).toBe(101)
  expect(await shards()).toEqual([{ calls: 16 }])
  expect((await admin(send, legacy, "delete")).ok).toBe(true)
})

test("only the relay may name a TCP client, and one client cannot drain a shard", async () => {
  const signed: Send = (url, init) => {
    const headers = new Headers(init?.headers)
    headers.set("x-test-signed", "1")
    return send(url, { ...init, headers })
  }
  const fleet = await create(signed)
  const password = new URL(fleet.databaseUrl ?? "").password
  const name = createHash("sha256").update(fleet.id).digest("hex")
  const shard = `tcp-${name[0]}`
  const storage = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name: shard })
  const keys = async () => (await storage.exec("SELECT key FROM shares")).map((r) => r.key)
  const of = (ip: string) => `calls/${shareKey(ip, signingKey)}`
  expect((await tcp(password, relay, "203.0.113.9")).status).toBe(101)
  expect((await tcp(password, "192.0.2.1", "203.0.113.50")).status).toBe(101)
  expect(await keys()).toEqual(expect.arrayContaining([of("203.0.113.9"), of("192.0.2.1")]))
  expect(await keys()).not.toContain(of("203.0.113.50"))
  expect(await keys()).not.toContain(of(relay))
  await storage.exec(
    "UPDATE shares SET n=? WHERE key=?",
    Math.floor(TCP_CALLS / 10),
    of("203.0.113.9"),
  )
  await mf.unsafeEvictDurableObject("fleet", "Budget", { name: shard })
  const spent = await tcp(password, relay, "203.0.113.9")
  expect(spent.status).toBe(429)
  expect(Number(spent.retry)).toBeGreaterThan(0)
  // An older relay that names nobody, and every other client, are unaffected.
  expect((await tcp(password, relay)).status).toBe(101)
  expect((await tcp(password, relay, "203.0.113.10")).status).toBe(101)
  expect((await admin(signed, fleet, "delete")).status).toBe(200)
})

const meteredShard = async () => {
  for (const digit of "0123456789abcdef") {
    const name = `tcp-${digit}`
    const shard = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name })
    if ((await shard.exec("SELECT name FROM sqlite_master WHERE name='meters'")).length)
      if ((await shard.exec("SELECT 1 FROM meters")).length) return { name, shard }
  }
  throw new Error("No shard metered the write")
}

test("every write is paid for in rows and leased bytes before it lands", async () => {
  const fleet = await create(send)
  const emails = `${fleet.urls.resend}/emails`
  const headers = { authorization: "Bearer re_test", "content-type": "application/json" }
  const write = (text = "hello") =>
    send(emails, {
      method: "POST",
      headers,
      body: JSON.stringify({
        from: "sender@example.com",
        to: ["user@example.com"],
        subject: "Synthetic",
        text,
      }),
    })
  const read = () => send(emails, { headers })
  expect((await write()).status).toBe(200)
  const { name, shard } = await meteredShard()
  const storage = await inspect(fleet)
  const usage = async () =>
    JSON.parse(((await storage.exec("SELECT usage FROM fleet"))[0] as { usage: string }).usage)
  const held = (await usage()).lease as { bytes: number; until: number }
  expect(held.bytes).toBeGreaterThan(0)
  expect(held.until).toBeGreaterThan(day + 7)
  const live = async () =>
    ((await shard.exec("SELECT coalesce(sum(bytes),0) AS n FROM leases"))[0] as { n: number }).n
  expect(await live()).toBe(held.bytes)
  const reload = async () => {
    await mf.unsafeEvictDurableObject("fleet", "Budget", { name })
    await evict(fleet)
  }

  // A spent row pool refuses writes for the rest of the UTC day; reads keep working.
  await shard.exec("UPDATE meters SET n=? WHERE kind='rows'", ROWS)
  await reload()
  const refused = await write()
  expect(refused.status).toBe(429)
  expect(await refused.text()).toContain("write capacity")
  expect(Number(refused.headers.get("retry-after"))).toBeGreaterThan(0)
  expect((await read()).status).toBe(200)
  await shard.exec("UPDATE meters SET n=0")

  // A full storage ceiling refuses growth with 507, yet bytes already held still renew.
  await shard.exec("INSERT INTO leases VALUES(?, 225000000)", day + 40)
  await reload()
  expect((await write()).status).toBe(200)
  const full = await write("a".repeat(220_000))
  expect(full.status).toBe(507)
  expect(Number(full.headers.get("retry-after"))).toBeGreaterThan(0)
  expect((await usage()).lease).toEqual(held)
  await shard.exec("DELETE FROM leases WHERE day=?", day + 40)

  // A lost release only holds capacity until the lease ends, then it is forgotten.
  await shard.exec("UPDATE leases SET day=? WHERE day=?", day - 1, held.until)
  await reload()
  expect((await write("b".repeat(220_000))).status).toBe(200)
  const grown = (await usage()).lease as { bytes: number }
  expect(grown.bytes).toBeGreaterThan(held.bytes)
  expect(await live()).toBe(grown.bytes)

  // Deleting a fleet gives its bytes back at once.
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
  expect(await live()).toBe(0)
}, 30_000)

test("a fleet that keeps one source writing stops at its share of the row pool", async () => {
  const fleet = await create(send)
  const write = (source: string) =>
    send(`${fleet.urls.resend}/emails`, {
      method: "POST",
      headers: {
        authorization: "Bearer re_test",
        "content-type": "application/json",
        "x-test-source": source,
      },
      body: JSON.stringify({
        from: "a@example.com",
        to: ["b@example.com"],
        subject: "s",
        text: "t",
      }),
    })
  expect((await write("192.0.2.1")).status).toBe(200)
  const { name, shard } = await meteredShard()
  const key = `rows/${shareKey("192.0.2.1")}`
  expect((await shard.exec("SELECT key FROM shares")).map((r) => r.key)).toContain(key)
  await shard.exec("UPDATE shares SET n=? WHERE key=?", ROWS / 10, key)
  await mf.unsafeEvictDurableObject("fleet", "Budget", { name })
  await evict(fleet)
  expect((await write("192.0.2.1")).status).toBe(429)
  expect((await write("192.0.2.2")).status).toBe(200)
  expect((await admin(send, fleet, "delete")).ok).toBe(true)
}, 30_000)

test("a new fleet cannot exist without a storage lease, and existing fleets keep working", async () => {
  const signed: Send = (url, init) => {
    const headers = new Headers(init?.headers)
    headers.set("x-test-signed", "1")
    return send(url, { ...init, headers })
  }
  const existing = await create(signed)
  const read = (fleet: Fleet) =>
    signed(`${fleet.urls.resend}/emails`, { headers: { authorization: "Bearer re_test" } })
  expect((await read(existing)).status).toBe(200)
  for (const digit of "0123456789abcdef") {
    const name = `tcp-${digit}`
    const shard = await mf.unsafeGetDurableObjectStorage("fleet", "Budget", { name })
    expect((await send(`${api}/healthz`, { headers: { "x-test-budget": name } })).status).toBe(204)
    await shard.exec("INSERT INTO leases VALUES(?, 225000000)", day + 40)
  }
  const fresh = await create(signed)
  const scope = { name: `signed-${object(fresh).name}` }
  const store = await mf.unsafeGetDurableObjectStorage("fleet", "Fleet", scope)
  const full = await read(fresh)
  expect(full.status).toBe(507)
  expect(Number(full.headers.get("retry-after"))).toBeGreaterThan(0)
  expect(await store.exec("SELECT name FROM sqlite_master WHERE name='fleet'")).toHaveLength(0)
  expect((await read(existing)).status).toBe(200)
  expect((await admin(signed, existing, "delete")).status).toBe(200)
})

test("hosted services support drop-in SDK semantics, admin workflows, and read purity", async () => {
  const { gzipSync } = await import("node:zlib")
  const {
    CompleteMultipartUploadCommand,
    CreateMultipartUploadCommand,
    HeadObjectCommand,
    UploadPartCommand,
  } = await import("@aws-sdk/client-s3")
  const fleet = await create(send)
  const local = (url: string) => origin + url.slice(api.length)
  const source = "192.0.2.1"
  const s3 = new S3Client({
    endpoint: local(fleet.urls.s3),
    region: "us-east-1",
    forcePathStyle: true,
    credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
  })
  s3.middlewareStack.add(
    (next) => (args) => {
      ;(args.request as { headers: Record<string, string> }).headers["x-test-source"] = source
      return next(args)
    },
    { step: "build" },
  )
  // Cold HEAD on missing key does not flush a snapshot.
  const head404 = await send(`${fleet.urls.s3}/dropin/nope`, { method: "HEAD" })
  expect(head404.status).toBe(404)
  expect(((await (await admin(send, fleet, "status")).json()) as { writes: number }).writes).toBe(0)
  await s3.send(new CreateBucketCommand({ Bucket: "dropin" }))

  // ContentEncoding gzip and encoded %25 key work; HeadObject preserves ContentLength.
  await s3.send(
    new PutObjectCommand({
      Bucket: "dropin",
      Key: "100%report.txt",
      Body: new Uint8Array([10, 20, 30, 40]),
      ContentType: "text/plain",
      ContentEncoding: "gzip",
    }),
  )
  const head = await s3.send(new HeadObjectCommand({ Bucket: "dropin", Key: "100%report.txt" }))
  expect(head.ContentLength).toBe(4)
  expect(head.ContentEncoding).toBe("gzip")

  // aws-chunked streaming upload succeeds through the hosted gateway.
  const chunkedBody = "5\r\nhello\r\n0\r\n\r\n"
  const chunkedPut = await send(`${fleet.urls.s3}/dropin/streamed.txt`, {
    method: "PUT",
    headers: {
      authorization: "AWS4-HMAC-SHA256 Credential=fixture",
      "content-encoding": "aws-chunked",
      "x-amz-content-sha256": "STREAMING-UNSIGNED-PAYLOAD-TRAILER",
      "x-amz-decoded-content-length": "5",
      "content-type": "text/plain",
    },
    body: chunkedBody,
  })
  expect(chunkedPut.status).toBe(200)
  expect(await (await send(`${fleet.urls.s3}/dropin/streamed.txt`)).text()).toBe("hello")

  // V4 presigned GetObject URL signed against /f/<id>/s3/... with fixture/fixture verifies.
  const { createHmac: hmacSign } = await import("node:crypto")
  const hmac = (key: string | Buffer, data: string) => hmacSign("sha256", key).update(data).digest()
  const presignUrl = new URL(`${fleet.urls.s3}/dropin/streamed.txt`)
  const amzDate = new Date()
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d+Z$/, "Z")
  const dateStamp = amzDate.slice(0, 8)
  const scope = `${dateStamp}/us-east-1/s3/aws4_request`
  presignUrl.searchParams.set("X-Amz-Algorithm", "AWS4-HMAC-SHA256")
  presignUrl.searchParams.set("X-Amz-Credential", `fixture/${scope}`)
  presignUrl.searchParams.set("X-Amz-Date", amzDate)
  presignUrl.searchParams.set("X-Amz-Expires", "300")
  presignUrl.searchParams.set("X-Amz-SignedHeaders", "host")
  const sortedQuery = [...presignUrl.searchParams.entries()]
    .sort(([a, av], [b, bv]) => (a === b ? av.localeCompare(bv) : a.localeCompare(b)))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&")
  const canonical = [
    "GET",
    presignUrl.pathname,
    sortedQuery,
    `host:${presignUrl.host}\n`,
    "host",
    "UNSIGNED-PAYLOAD",
  ].join("\n")
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    createHash("sha256").update(canonical).digest("hex"),
  ].join("\n")
  const kDate = hmac("AWS4fixture", dateStamp)
  const kRegion = hmac(kDate, "us-east-1")
  const kService = hmac(kRegion, "s3")
  const kSigning = hmac(kService, "aws4_request")
  presignUrl.searchParams.set(
    "X-Amz-Signature",
    hmacSign("sha256", kSigning).update(stringToSign).digest("hex"),
  )
  const presignedGet = await send(presignUrl.toString())
  expect(presignedGet.status).toBe(200)
  expect(await presignedGet.text()).toBe("hello")

  // Small multipart upload (2 parts < 5 MiB) works end-to-end and returns application/xml.
  const mpu = await s3.send(new CreateMultipartUploadCommand({ Bucket: "dropin", Key: "big.bin" }))
  const p1 = await s3.send(
    new UploadPartCommand({
      Bucket: "dropin",
      Key: "big.bin",
      UploadId: mpu.UploadId,
      PartNumber: 1,
      Body: "hello ",
    }),
  )
  const p2 = await s3.send(
    new UploadPartCommand({
      Bucket: "dropin",
      Key: "big.bin",
      UploadId: mpu.UploadId,
      PartNumber: 2,
      Body: "world",
    }),
  )
  const completed = await s3.send(
    new CompleteMultipartUploadCommand({
      Bucket: "dropin",
      Key: "big.bin",
      UploadId: mpu.UploadId,
      MultipartUpload: {
        Parts: [
          { PartNumber: 1, ETag: p1.ETag },
          { PartNumber: 2, ETag: p2.ETag },
        ],
      },
    }),
  )
  expect(completed.Location).toContain(`/f/${fleet.id}/s3/dropin/big.bin`)
  const merged = await s3.send(new GetObjectCommand({ Bucket: "dropin", Key: "big.bin" }))
  expect(await merged.Body?.transformToString()).toBe("hello world")

  // ListBuckets returns application/xml while uploaded XML stays text/plain.
  const bucketsRes = await send(`${fleet.urls.s3}/`)
  expect(bucketsRes.headers.get("content-type")).toBe("application/xml")
  await s3.send(
    new PutObjectCommand({
      Bucket: "dropin",
      Key: "evil.xml",
      Body: "<svg onload=alert(1)/>",
      ContentType: "application/xml",
    }),
  )
  expect((await send(`${fleet.urls.s3}/dropin/evil.xml`)).headers.get("content-type")).toBe(
    "text/plain",
  )

  // Turnstile token issuance -> siteverify -> attempts.
  const issued = await send(`${endpoint}/${fleet.id}/admin/turnstile/issue`, {
    method: "POST",
    headers: { authorization: `Bearer ${fleet.adminToken}`, "content-type": "application/json" },
    body: JSON.stringify({ hostname: "app.example.test" }),
  })
  expect(issued.status).toBe(200)
  const { token: tsToken } = (await issued.json()) as { token: string }
  const verified = await send(`${fleet.urls.turnstile}/turnstile/v0/siteverify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret: "mock_secret", response: tsToken }),
  })
  expect(await verified.json()).toMatchObject({ success: true })
  const attempts = await send(`${endpoint}/${fleet.id}/admin/turnstile/attempts`, {
    headers: { authorization: `Bearer ${fleet.adminToken}` },
  })
  expect(attempts.status).toBe(200)

  // Slack outbox works and expanded GET does not trigger snapshot rewrites.
  expect(
    (
      await send(`${fleet.urls.slack}/api/chat.postMessage`, {
        method: "POST",
        headers: { authorization: "Bearer xoxb-test", "content-type": "application/json" },
        body: JSON.stringify({ channel: "C123", text: "Hello outbox" }),
      })
    ).status,
  ).toBe(200)
  const slackOutbox = await send(`${endpoint}/${fleet.id}/admin/slack/outbox`, {
    headers: { authorization: `Bearer ${fleet.adminToken}` },
  })
  expect(slackOutbox.status).toBe(200)
  const slackMsgs = (await slackOutbox.json()) as { messages: { text?: string }[] }
  expect(slackMsgs.messages.some((m) => m.text === "Hello outbox")).toBe(true)
  const beforeSlackGet = ((await (await admin(send, fleet, "status")).json()) as { writes: number })
    .writes
  expect(
    (
      await send(`${fleet.urls.slack}/api/conversations.list`, {
        headers: { authorization: "Bearer xoxb-test" },
      })
    ).status,
  ).toBe(200)
  expect(((await (await admin(send, fleet, "status")).json()) as { writes: number }).writes).toBe(
    beforeSlackGet,
  )

  // Stripe Checkout Session completion + Idempotent-Replayed + zero-write GET 404.
  const csRes = await send(`${fleet.urls.stripe}/v1/checkout/sessions`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk_test_emulates",
      "content-type": "application/x-www-form-urlencoded",
      "idempotency-key": "cs-idem-1",
    },
    body: new URLSearchParams({
      mode: "payment",
      success_url: "https://app.example.test/ok",
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][unit_amount]": "500",
      "line_items[0][price_data][product_data][name]": "Test",
      "line_items[0][quantity]": "1",
    }),
  })
  expect(csRes.status).toBe(200)
  const cs = (await csRes.json()) as { id: string }
  const csReplay = await send(`${fleet.urls.stripe}/v1/checkout/sessions`, {
    method: "POST",
    headers: {
      authorization: "Bearer sk_test_emulates",
      "content-type": "application/x-www-form-urlencoded",
      "idempotency-key": "cs-idem-1",
    },
    body: new URLSearchParams({
      mode: "payment",
      success_url: "https://app.example.test/ok",
      "line_items[0][price_data][currency]": "usd",
      "line_items[0][price_data][unit_amount]": "500",
      "line_items[0][price_data][product_data][name]": "Test",
      "line_items[0][quantity]": "1",
    }),
  })
  expect(csReplay.headers.get("idempotent-replayed")).toBe("true")
  const csDone = await send(
    `${endpoint}/${fleet.id}/admin/stripe/checkout/sessions/${cs.id}/complete`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${fleet.adminToken}`, "content-type": "application/json" },
      body: JSON.stringify({ email: "buyer@example.test" }),
    },
  )
  expect(csDone.status).toBe(200)
  expect(await csDone.json()).toMatchObject({ status: "complete", payment_status: "paid" })
  const beforeStripe404 = (
    (await (await admin(send, fleet, "status")).json()) as { writes: number }
  ).writes
  expect(
    (
      await send(`${fleet.urls.stripe}/v1/customers/cus_does_not_exist`, {
        headers: { authorization: "Bearer sk_test_emulates" },
      })
    ).status,
  ).toBe(404)
  expect(((await (await admin(send, fleet, "status")).json()) as { writes: number }).writes).toBe(
    beforeStripe404,
  )

  // Expo Push gzip request succeeds.
  const expoBody = gzipSync(JSON.stringify([{ to: "ExpoPushToken[gzip]", title: "Hi" }]))
  const expoRes = await send(`${fleet.urls["expo-push"]}/--/api/v2/push/send`, {
    method: "POST",
    headers: { "content-type": "application/json", "content-encoding": "gzip" },
    body: expoBody,
  })
  expect(expoRes.status).toBe(200)

  // Twilio preserves x-twilio-error-code on errors.
  const account = `AC${"0".repeat(32)}`
  const twErr = await send(
    `${fleet.urls.twilio}/api/2010-04-01/Accounts/${account}/Messages.json`,
    {
      method: "POST",
      headers: {
        authorization: `Basic ${btoa(`${account}:fixture-token`)}`,
        "content-type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({ To: "bad", From: "+15005550001", Body: "x" }),
    },
  )
  expect(twErr.status).toBeGreaterThanOrEqual(400)
  expect(twErr.headers.get("x-twilio-error-code")).toBeTruthy()

  // YouTube read performs 0 snapshot writes.
  const beforeYt = ((await (await admin(send, fleet, "status")).json()) as { writes: number })
    .writes
  expect(
    (await send(`${fleet.urls.youtube}/youtube/v3/search?part=snippet&q=a&key=mock_youtube_key`))
      .status,
  ).toBe(200)
  expect(((await (await admin(send, fleet, "status")).json()) as { writes: number }).writes).toBe(
    beforeYt,
  )

  // GitHub browser origin supports PUT, PATCH, DELETE and encoded %2F refs.
  const ghVisit = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers)
    headers.set("x-test-host", new URL(fleet.origins.github).host)
    headers.set("x-test-source", source)
    return fetch(origin + path, { ...init, headers, redirect: "manual" })
  }
  const ghCallback = "https://app.example.test/gh-callback"
  const ghBack = await ghVisit("/login/oauth/callback", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      login: "admin",
      redirect_uri: ghCallback,
      scope: "repo",
      state: "g2",
      client_id: "Iv1.fixture",
    }).toString(),
  })
  expect(ghBack.status).toBe(302)
  const ghCode = new URL(ghBack.headers.get("location") ?? "").searchParams.get("code") ?? ""
  const ghExchanged = (await (
    await ghVisit("/login/oauth/access_token", {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify({ client_id: "Iv1.fixture", client_secret: "fixture", code: ghCode }),
    })
  ).json()) as { access_token: string }
  const ghAuth = {
    authorization: `Bearer ${ghExchanged.access_token}`,
    "content-type": "application/json",
  }
  const seedRepo = await send(`${endpoint}/${fleet.id}/admin/github/repositories`, {
    method: "POST",
    headers: { authorization: `Bearer ${fleet.adminToken}`, "content-type": "application/json" },
    body: JSON.stringify({ owner: "admin", name: "demo", defaultBranch: "main" }),
  })
  expect(seedRepo.status).toBe(201)
  const putFile = await ghVisit("/repos/admin/demo/contents/hello.txt", {
    method: "PUT",
    headers: ghAuth,
    body: JSON.stringify({
      message: "add hello",
      content: Buffer.from("hi").toString("base64"),
    }),
  })
  expect(putFile.status).toBe(201)
  const { content } = (await putFile.json()) as { content: { sha: string } }
  const patched = await ghVisit("/repos/admin/demo", {
    method: "PATCH",
    headers: ghAuth,
    body: JSON.stringify({ description: "updated via PATCH" }),
  })
  expect(patched.status).toBe(200)
  expect(((await patched.json()) as { description: string }).description).toBe("updated via PATCH")
  const delFile = await ghVisit("/repos/admin/demo/contents/hello.txt", {
    method: "DELETE",
    headers: ghAuth,
    body: JSON.stringify({ message: "rm hello", sha: content.sha }),
  })
  expect(delFile.status).toBe(200)
  const encodedBranch = await ghVisit("/repos/admin/demo/branches/feat%2Fmissing", {
    headers: ghAuth,
  })
  expect(encodedBranch.status).toBe(404)
  expect((await encodedBranch.json()) as { message?: string }).toHaveProperty("message")

  // OAuth JWKS signing key persists across DO eviction.
  const visitGoogle = (path: string) => {
    const headers = new Headers()
    headers.set("x-test-host", new URL(fleet.origins.google).host)
    headers.set("x-test-source", source)
    return fetch(origin + path, { headers })
  }
  const jwks1 = (await (await visitGoogle("/oauth2/v3/certs")).json()) as {
    keys: { kid: string }[]
  }
  await evict(fleet)
  const jwks2 = (await (await visitGoogle("/oauth2/v3/certs")).json()) as {
    keys: { kid: string }[]
  }
  expect(jwks2.keys[0]?.kid).toBe(jwks1.keys[0]?.kid)

  expect((await admin(send, fleet, "delete")).ok).toBe(true)
}, 30_000)

test("schema invariants, browser DNS labels, templates order, and signing key rotation", async () => {
  const { browserServices, browserOrigins } = await import("../src/browser.js")
  const { issue, signingKeys, templates, verify } = await import("../src/capability.js")
  const { readState, initialState } = await import("../src/state.js")
  expect(templates.slice(0, 4)).toEqual(["empty", "extensions", "notes", "demo"])
  const oldKey = "old-key-material-at-least-32-chars-0001"
  const newKey = "new-key-material-at-least-32-chars-0002"
  const oldGrant = await issue(oldKey, false, 0, "forever")
  const ring = signingKeys(newKey, oldKey)
  expect((await verify(ring, oldGrant.id))?.id).toBe(oldGrant.id)
  expect((await verify(ring, oldGrant.database, true))?.database).toBe(oldGrant.database)
  expect(await verify(newKey, oldGrant.id)).toBeUndefined()
  const origins = await browserOrigins(oldGrant.id)
  for (const alias of Object.keys(browserServices)) {
    const label = new URL(origins[alias as keyof typeof origins]).hostname.split(".")[0] ?? ""
    expect(label.length).toBeLessThanOrEqual(63)
  }
  // Future retention tier and additive fields stay readable.
  const future = readState(
    JSON.stringify({ ...initialState(), retentionDays: 30, futureField: "ok" }),
  ) as Record<string, unknown>
  expect(future.retentionDays).toBe(30)
  expect(future.futureField).toBe("ok")
  // Non-object JSON throws cleanly instead of TypeError.
  expect(() => readState("null")).toThrow("Invalid hosted fleet index")
})
