import assert from "node:assert/strict"
import Stripe from "stripe"

export const api = "https://fleet.emulates.dev"
export const endpoint = `${api}/v1/fleets`
export const namespace = "x-emulates-namespace"
export type Send = (url: string, init?: RequestInit) => Promise<Response>
export type Fleet = {
  id: string
  databaseUrl?: string
  tcpUrls?: Record<string, string>
  adminToken: string
  urls: Record<
    | "stripe"
    | "resend"
    | "slack"
    | "airtable"
    | "turnstile"
    | "expo-push"
    | "twilio"
    | "s3"
    | "tmdb"
    | "youtube",
    string
  >
  /** Per-fleet browser origins: sign-in providers and GitHub. */
  origins: Record<"google" | "oidc" | "github", string>
}
type Status = { loaded: string[]; writes: number; bytes: number }

export function admin(
  send: Send,
  fleet: Fleet,
  action: "reset" | "status" | "delete",
  ns = "default",
) {
  return send(`${endpoint}/${fleet.id}${action === "delete" ? "" : `/${action}`}`, {
    method: { reset: "POST", status: "GET", delete: "DELETE" }[action],
    headers: { authorization: `Bearer ${fleet.adminToken}`, [namespace]: ns },
  })
}

async function status(send: Send, fleet: Fleet) {
  const response = await admin(send, fleet, "status")
  assert.equal(response.status, 200, "fleet status")
  return (await response.json()) as Status
}

export async function create(send: Send) {
  const response = await send(endpoint, { method: "POST" })
  assert(response.ok, `create fleet returned ${response.status}`)
  return (await response.json()) as Fleet
}

function fixture(send: Send, fleet: Fleet, ns: string) {
  const stripe = new Stripe("sk_test_emulates", {
    host: new URL(fleet.urls.stripe).hostname,
    maxNetworkRetries: 0,
    httpClient: Stripe.createFetchHttpClient((url: string, init: RequestInit) => {
      const { pathname, search } = new URL(url)
      const headers = new Headers(init.headers)
      headers.set(namespace, ns)
      return send(fleet.urls.stripe + pathname + search, { ...init, headers })
    }),
  })
  const headers = {
    [namespace]: ns,
    authorization: "Bearer re_test",
    "content-type": "application/json",
  }
  const emails = `${fleet.urls.resend}/emails`
  return {
    stripe,
    async sendMessage() {
      const response = await send(emails, {
        method: "POST",
        headers,
        body: JSON.stringify({
          from: "sender@example.com",
          to: ["recipient@example.com"],
          subject: "Fleet smoke",
          text: "Synthetic fixture",
        }),
      })
      assert.equal(response.status, 200, "send synthetic email")
      const { id } = (await response.json()) as { id: string }
      assert(id)
      return id
    },
    async check(count: number) {
      const { data } = await stripe.customers.list()
      assert.equal(data.length, count, "customer count")
      // Exercise the SDK-friendly header route against the same state as the returned URLs.
      const response = await send(`${api}/emails`, {
        headers: { ...headers, "x-emulates-fleet": fleet.id, "x-emulates-service": "resend" },
      })
      assert.equal(response.status, 200, "read synthetic email")
      assert.equal(
        ((await response.json()) as { data: unknown[] }).data.length,
        count,
        "email count",
      )
    },
  }
}

// Keep the same client, fixtures and assertions on workerd and live HTTPS. Only Miniflare can evict.
export async function smoke(
  send: Send,
  evict?: (fleet: Fleet) => Promise<void>,
  exercise?: (fleets: Fleet[]) => Promise<void>,
) {
  const health = await send(`${api}/healthz`)
  assert.equal(health.status, 200, "fleet health")
  assert.deepEqual(await health.json(), { ok: true }, "unexpected health response")
  const fleets: Fleet[] = []
  try {
    const first = await create(send)
    fleets.push(first)
    const other = await create(send)
    fleets.push(other)
    assert(first.id !== other.id && first.adminToken !== other.adminToken)
    for (const { urls } of fleets) {
      assert(urls.stripe !== urls.resend)
      for (const url of Object.values(urls)) assert(new URL(url).origin === api)
    }
    assert.deepEqual((await status(send, first)).loaded, [])
    const wrong = { ...first, adminToken: other.adminToken }
    for (const action of ["reset", "status", "delete"] as const)
      assert.equal((await admin(send, wrong, action)).status, 401, `unauthorized ${action}`)

    const a = fixture(send, first, "worker-a")
    const b = fixture(send, first, "worker-b")
    const c = fixture(send, other, "worker-a")
    const email = "parallel@example.com"
    const start = performance.now()
    const [customer] = await Promise.all(
      [a, b, c].map(({ stripe }) => stripe.customers.create({ email })),
    )
    const cold = performance.now() - start
    assert(customer)
    const created = await status(send, first)
    assert.deepEqual(created.loaded, ["stripe"])
    assert(created.bytes > 0 && created.writes > 0)
    const warm = performance.now()
    const read = await a.stripe.customers.retrieve(customer.id)
    assert(!read.deleted && read.email === email)
    const readMs = performance.now() - warm
    const afterRead = await status(send, first)
    assert.equal(afterRead.writes, created.writes, "warm Stripe retrieve rewrote a snapshot")
    console.log(
      `Stripe: 3 parallel first creates ${cold.toFixed(1)} ms, warm retrieve ${readMs.toFixed(1)} ms, first fleet ${created.writes} snapshot writes (${created.bytes} bytes), ${afterRead.writes - created.writes} read rewrites`,
    )

    await Promise.all([a, b, c].map((client) => client.sendMessage()))
    assert.deepEqual((await status(send, first)).loaded.sort(), ["resend", "stripe"])
    if (evict) {
      await evict(first)
      assert.deepEqual((await status(send, first)).loaded, [])
    }
    await Promise.all([a.check(1), b.check(1), c.check(1)])
    if (evict) await evict(first)
    assert.equal((await admin(send, first, "reset", "worker-a")).status, 200, "namespace reset")
    if (evict) await evict(first)
    await Promise.all([a.check(0), b.check(1), c.check(1)])
    const { urls } = first
    const post = (url: string, body: unknown, authorization = "") =>
      send(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(authorization ? { authorization } : {}),
        },
        body: JSON.stringify(body),
      })
    const slack = await post(
      `${urls.slack}/api/chat.postMessage`,
      { channel: "C123", text: "Synthetic" },
      "Bearer xoxb-test",
    )
    assert.equal(slack.status, 200, "Slack chat.postMessage")
    assert.equal(((await slack.json()) as { ok: boolean }).ok, true, "Slack message")
    const bases = await send(`${urls.airtable}/v0/meta/bases`, {
      headers: { authorization: "Bearer mock_airtable_token" },
    })
    assert.equal(bases.status, 200, "Airtable list bases")
    assert(((await bases.json()) as { bases: unknown[] }).bases.length > 0, "Airtable fixture")
    const push = await post(`${urls["expo-push"]}/--/api/v2/push/send`, [
      { to: "ExpoPushToken[fixture]" },
    ])
    assert.equal(push.status, 200, "Expo Push send")
    assert.equal(
      ((await push.json()) as { data: { status: string }[] }).data[0]?.status,
      "ok",
      "Expo Push ticket",
    )
    const verify = await post(`${urls.turnstile}/turnstile/v0/siteverify`, {
      secret: "mock_secret",
      response: "invalid",
    })
    assert.equal(verify.status, 200, "Turnstile siteverify")
    assert.equal(
      ((await verify.json()) as { success: boolean }).success,
      false,
      "Turnstile rejects invalid token",
    )
    assert.equal((await send(`${first.urls.resend}/emails`)).status, 401, "vendor authorization")
    assert.equal(
      (
        await send(`${first.urls.resend}/emails`, {
          method: "POST",
          body: "x".repeat(256 * 1024 + 1),
        })
      ).status,
      413,
      "request limit",
    )
    await exercise?.(fleets)
  } finally {
    const removed = await Promise.all(fleets.map((fleet) => admin(send, fleet, "delete")))
    for (const response of removed) assert(response.ok, `delete returned ${response.status}`)
    for (const fleet of fleets) {
      assert.equal((await admin(send, fleet, "status")).status, 404, "removed fleet")
      assert.equal((await send(`${fleet.urls.stripe}/v1/customers`)).status, 404, "removed service")
    }
  }
}
