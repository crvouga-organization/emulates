import { expect, test } from "bun:test"
import { createRuntime, KILL_BILL_NAMESPACE } from "./src/index.js"

function fixture(fetch: (request: Request) => Promise<Response>) {
  const runtime = createRuntime({
    notificationDelayMs: 0,
    clock: { now: () => Date.parse("2030-01-01T12:00:00Z") },
    webhooks: { fetch },
  })
  const post = (path: string, body?: unknown) =>
    runtime.fetch(
      new Request(`http://mock/1.0/kb${path}`, {
        method: "POST",
        headers: {
          authorization: `Basic ${btoa("admin:password")}`,
          "content-type": "application/json",
          "x-killbill-apikey": "bob",
          "x-killbill-apisecret": "lazar",
          "x-killbill-createdby": "callback-drain",
        },
        body: JSON.stringify(body),
      }),
    )
  const register = () =>
    post("/tenants/registerNotificationCallback?cb=https://callback.invalid/kb")
  return { post, register, webhooks: runtime.webhooks }
}

for (const barrier of ["idle", "flush"] as const) {
  test(`${barrier} waits for queued, running and callback-triggered tenant deliveries`, async () => {
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const seen: string[] = []
    const { post, register, webhooks } = fixture(async (request) => {
      const event = (await request.json()) as {
        eventType: string
        accountId: string
        objectId: string
      }
      seen.push(event.eventType)
      if (seen.length === 1) {
        entered.resolve()
        await release.promise
      }
      if (event.eventType === "INVOICE_CREATION")
        await post(`/invoices/${event.objectId}/payments?externalPayment=true`, {
          accountId: event.accountId,
          purchasedAmount: 100,
          currency: "USD",
        })
      return new Response(null, { status: 204 })
    })
    const account = await post("/accounts", { currency: "USD" })
    const accountId = account.headers.get("location")?.split("/").at(-1)
    await post(`/accounts/${accountId}/tags`, ["00000000-0000-0000-0000-000000000001"])
    await register()
    await post("/subscriptions", { accountId, planName: "standard-monthly" })
    expect(seen).toEqual([])
    expect(webhooks.pending()).toBe(5)
    expect(webhooks.pending(KILL_BILL_NAMESPACE)).toBe(5)
    expect(webhooks.pending("kill-bill:other")).toBe(0)
    let settled = false
    const drained = webhooks[barrier]().then(() => {
      settled = true
    })
    await entered.promise
    await webhooks.idle("kill-bill:other")
    expect(settled).toBe(false)
    expect(seen).toEqual(["SUBSCRIPTION_CREATION"])
    release.resolve()
    await drained
    expect(seen).toEqual([
      "SUBSCRIPTION_CREATION",
      "ENTITLEMENT_CREATION",
      "ACCOUNT_CHANGE",
      "SUBSCRIPTION_CREATION",
      "INVOICE_CREATION",
      "PAYMENT_SUCCESS",
      "INVOICE_PAYMENT_SUCCESS",
    ])
    expect(webhooks.pending()).toBe(0)
  })
}

test("flush leaves future tenant retries until the test clock advances", async () => {
  let attempts = 0
  const { post, register, webhooks } = fixture(
    async () => new Response(null, { status: ++attempts === 1 ? 503 : 204 }),
  )
  await register()
  await post("/accounts", { currency: "USD" })
  await webhooks.flush()
  expect(attempts).toBe(1)
  expect(webhooks.pending()).toBe(0)
  await post("/test/clock?requestedDate=2030-01-01T12:16:00Z")
  await webhooks.idle(KILL_BILL_NAMESPACE)
  expect(attempts).toBe(2)
  expect(webhooks.pending()).toBe(0)
})
