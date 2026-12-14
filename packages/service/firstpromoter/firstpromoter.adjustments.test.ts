import { expect, test } from "bun:test"
import { createServer } from "./src/server.js"

const serve = async () => {
  const notifications: unknown[] = []
  const server = await createServer({
    webhooks: {
      url: "http://receiver.test/events",
      events: ["commission.created"],
      fetch: async (request) => {
        notifications.push(await request.json())
        return new Response(null, { status: 204 })
      },
    },
  })
  server.runtime.clock.freeze()
  server.runtime.clock.set(Date.parse("2026-10-04T12:00:00Z"))
  const call = async (path: string, body?: unknown, status = 200, namespace = "default") => {
    const response = await fetch(server.url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: "Bearer fixture",
        "account-id": "fixture",
        "x-api-key": "fixture",
        "content-type": "application/json",
        "x-mockingbird-namespace": namespace,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    expect(response.status).toBe(status)
    return status === 204 ? null : response.json()
  }
  const seed = async () => {
    const promoter = await call("/v2/company/promoters", { email: "partner@example.test" })
    const referral = await call("/v2/track/signup", {
      email: "buyer@example.test",
      uid: "buyer",
      promoter_id: promoter.id,
    })
    return { promoter, referral }
  }
  return { server, notifications, call, seed }
}

const sale = { uid: "buyer", event_id: "sale1", amount: 10000 }
const refund = { email: "buyer@example.test", event_id: "refund1", amount: "2500" }
const refundPath = "/v2/track/refund"
const cancelPath = "/v2/track/cancellation"

test("repeat purchases and replays agree across promoter, enrolment, list, campaign and v1", async () => {
  const { server, call, seed } = await serve()
  try {
    const { promoter } = await seed()
    const other = await call("/v2/company/promoters", { email: "second@example.test" })
    const report = async (count: number) => {
      const totals = { sales_count: count, revenue_amount: count * 10000, customers_count: 1 }
      const detail = await call(`/v2/company/promoters/${promoter.id}`)
      expect(detail.stats).toMatchObject(totals)
      expect(detail.promoter_campaigns[0].stats).toMatchObject(totals)
      const list = await call("/v2/company/promoters")
      expect(list.data).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: promoter.id, stats: detail.stats }),
          expect.objectContaining({
            id: other.id,
            stats: expect.objectContaining({ sales_count: 0, revenue_amount: 0 }),
          }),
        ]),
      )
      expect((await call("/v2/company/campaigns"))[0].stats).toMatchObject(totals)
      const legacy = await call(`/v1/promoters/show?id=${promoter.id}`)
      expect(legacy.promotions[0]).toMatchObject({ sales_count: count, sales_total: count * 10000 })
    }
    await report(0)
    await call("/v2/track/sale", sale)
    await report(1)
    const repeat = { ...sale, event_id: "sale2" }
    await call("/v2/track/sale", repeat)
    await report(2)
    await call("/v2/track/sale", repeat, 409)
    await report(2)
  } finally {
    await server.close()
  }
})

test("partial refund reverses commission once, preserves gross sales and restores its debit and replay guard", async () => {
  const { server, call, seed, notifications } = await serve()
  try {
    const { promoter, referral } = await seed()
    await call("/v2/track/sale", sale)
    for (const amount of [0, "0", "-1", "1.5", "10001", "9007199254740993", ""]) {
      await call(refundPath, { ...refund, amount }, 400)
    }
    await call(refundPath, { ...refund, event_id: " " }, 400)
    await call(refundPath, { ...refund, currency: "invalid" }, 422)
    await call(refundPath, { ...refund, email: "invalid" }, 422)
    await call(refundPath, { event_id: "unidentified", amount: "100" }, 400)
    await call(refundPath, { ...refund, sale_event_id: "unknown" }, 204)
    await call(refundPath, refund, 204, "isolated")
    const result = await call(refundPath, refund)
    expect(result).toMatchObject({
      type: "refund",
      amount_cents: -2500,
      lead: { id: referral.id },
      reward: { amount: -250, event_id: refund.event_id, conversion_amount: -2500, unit: "cash" },
      promoter: { id: promoter.id, earnings_balance: { cash: 750 } },
    })
    await call(refundPath, refund, 409)
    await server.runtime.webhooks.idle()
    expect(notifications).toHaveLength(2)
    expect(notifications[1]).toMatchObject({ data: { amount: -250 } })
    const rows = await call("/v2/company/commissions")
    expect(rows).toMatchObject([
      { id: result.reward.id, amount: -250, sale_amount: -2500 },
      { event_id: sale.event_id, amount: 1000, sale_amount: 10000 },
    ])
    const snapshot = await call("/__admin/snapshots", {}, 201)
    const remainder = {
      uid: sale.uid,
      sale_event_id: sale.event_id,
      event_id: "refund2",
      amount: "7500",
    }
    await call(refundPath, { ...remainder, amount: "7501" }, 400)
    expect((await call(refundPath, remainder)).promoter.current_balance.cash).toBe(0)
    await call(`/__admin/snapshots/${snapshot.id}/restore`, {})
    await call(refundPath, refund, 409)
    const detail = await call(`/v2/company/promoters/${promoter.id}`)
    expect(detail.stats).toMatchObject({
      sales_count: 1,
      revenue_amount: 10000,
      refunds_count: 1,
      net_revenue_amount: 7500,
    })
    expect((await call(`/v1/promoters/show?id=${promoter.id}`)).earnings_balance.cash).toBe(750)
    expect(await call("/v2/company/commissions")).toEqual(rows)
    await call(refundPath, remainder)
  } finally {
    await server.close()
  }
})

test("cancellation uses the fixture clock and inclusive filters before paging, preserving historical customers and sales", async () => {
  const { server, call, seed } = await serve()
  try {
    const { promoter, referral } = await seed()
    await call("/v2/track/sale", sale)
    await call(cancelPath, {}, 400)
    await call(cancelPath, { uid: 123 }, 422)
    await call(cancelPath, { uid: "missing" }, 400)
    const cancelled = await call(cancelPath, { uid: sale.uid })
    const expected = {
      id: referral.id,
      state: "cancelled",
      cancelled_at: "2026-10-04T12:00:00.000Z",
    }
    expect(cancelled).toMatchObject({
      type: "cancellation",
      amount_cents: null,
      reward: null,
      lead: expected,
    })
    server.runtime.clock.advance(86400000)
    expect(await call(cancelPath, { email: refund.email })).toEqual(cancelled)
    expect(await call(`/v2/company/referrals/${referral.id}`)).toMatchObject(expected)
    const detail = await call(`/v2/company/promoters/${promoter.id}`)
    expect(detail.stats).toMatchObject({
      active_customers_count: 0,
      customers_count: 1,
      sales_count: 1,
      revenue_amount: 10000,
    })
    expect(detail.promoter_campaigns[0].stats.active_customers_count).toBe(0)
    await call("/v2/track/signup", { email: "more@example.test", promoter_id: promoter.id })
    const path = "/v2/company/referrals?per_page=1&filters[state]=cancelled"
    await call(`${path}&filters[cancelled_at][from]=2026-02-30`, undefined, 422)
    const day = "&filters[cancelled_at][from]=2026-10-04&filters[cancelled_at][to]=2026-10-04"
    expect(await call(path + day)).toMatchObject([expected])
    expect(await call(`${path + day}&page=2`)).toEqual([])
    expect(await call(`${path}&filters[cancelled_at][from]=2026-10-05`)).toEqual([])
    expect(await call(`${path}&filters[cancelled_at][to]=2026-10-03`)).toEqual([])
    await call("/v2/track/sale", { ...sale, event_id: "returning" })
    expect(await call(path)).toEqual([])
    const report = `/v2/company/promoters/${promoter.id}/overview_report?group_by=day&columns=active_customers&columns=cancelled_customers_count&start_date=2026-10-04T00:00:00Z&end_date=2026-10-05T23:59:59Z`
    expect(await call(report)).toMatchObject([
      { data: { active_customers: 0, cancelled_customers_count: 1 } },
      { data: { active_customers: 2, cancelled_customers_count: 0 } },
    ])
    expect((await call(`/v2/company/promoters/${promoter.id}`)).stats).toMatchObject({
      active_customers_count: 2,
      customers_count: 2,
    })
  } finally {
    await server.close()
  }
})
