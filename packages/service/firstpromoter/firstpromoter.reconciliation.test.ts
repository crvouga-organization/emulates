import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createServer, type FirstPromoterServer } from "./src/server.js"

describe("FirstPromoter reconciliation over HTTP", () => {
  let server: FirstPromoterServer
  beforeEach(async () => {
    server = await createServer()
    server.runtime.clock.freeze()
    server.runtime.clock.set(Date.parse("2026-10-04T12:00:00Z"))
  })
  afterEach(async () => {
    await server.close()
  })
  const json = async <T extends object = object>(
    path: string,
    body?: unknown,
    expected = 200,
    namespace = "default",
  ): Promise<T> => {
    const response = await fetch(server.url + path, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: "Bearer fixture",
        "account-id": "fixture",
        "content-type": "application/json",
        "x-mockingbird-namespace": namespace,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    expect(response.status).toBe(expected)
    return (await response.json()) as T
  }
  const promoter = (email: string) =>
    json<{ id: number; promoter_campaigns: [{ id: number; campaign_id: number }] }>(
      "/v2/company/promoters",
      { email },
    )
  const commissions = "/v2/company/commissions"
  const payouts = "/v2/company/payouts"
  const snapshot = async () => (await json<{ id: string }>("/__admin/snapshots", {}, 201)).id
  const restore = (id: string) => json(`/__admin/snapshots/${id}/restore`, {})

  test("commission ordering honors filters, exploded fields, stable ties and page boundaries", async () => {
    const p = await promoter("ranking@example.test")
    const seed = (amount: number, sale_amount: number, status = "approved") => {
      server.runtime.clock.advance(1000)
      return json<{ id: number }>(
        "/__admin/commissions",
        { promoter_campaign_id: p.promoter_campaigns[0].id, amount, sale_amount, status },
        201,
      )
    }
    const a = await seed(30, 100)
    const b = await seed(10, 300)
    const c = await seed(20, 200)
    expect(await json(commissions)).toEqual([c, b, a])
    expect(await json(`${commissions}?sorting[amount]=asc`)).toEqual([b, c, a])
    expect(await json(`${commissions}?sorting[amount]=desc`)).toEqual([a, c, b])
    expect(await json(`${commissions}?sale_amount=desc`)).toEqual([b, c, a])
    expect(await json(`${commissions}?sorting[created_at]=asc`)).toEqual([a, b, c])
    const d = await seed(20, 120)
    await seed(5, 10, "pending")
    const path = `${commissions}?filters[status]=approved&sorting[amount]=asc&per_page=2`
    expect(await json(path)).toEqual([b, d])
    expect(await json(`${path}&page=2`)).toEqual([c, a])
    await json(`${commissions}?sorting[amount]=invalid`, undefined, 422)
  })

  test("mark_unfulfilled isolates namespaces and emits once per real change, even on replay", async () => {
    const p = await promoter("awards@example.test")
    const seed = (unit: string) =>
      json<{ id: number }>(
        "/__admin/commissions",
        {
          promoter_campaign_id: p.promoter_campaigns[0].id,
          amount: 10,
          unit,
          fulfilled: true,
          is_paid: true,
        },
        201,
      )
    const award = await seed("points")
    const cash = await seed("cash")
    const path = `${commissions}/mark_unfulfilled`
    await json(path, {}, 422)
    await json(path, { ids: [] }, 422)
    expect(await json(path, { ids: [award.id] }, 200, "other")).toMatchObject({ failed_count: 1 })
    expect(await json(`${commissions}?filters[fulfilled]=yes`)).toEqual([award])
    expect(await json(path, { ids: [award.id, cash.id, 999999] })).toMatchObject({
      status: "completed",
      processed_count: 1,
      failed_count: 2,
      action_label: "commission/mark_unfulfilled",
      processing_errors: [`Commission ${cash.id} is monetary`, "Commission 999999 not found"],
    })
    expect(await json(path, { ids: [award.id] })).toMatchObject({
      processed_count: 1,
      failed_count: 0,
    })
    expect(await json(`${commissions}?filters[fulfilled]=no`)).toEqual([
      { ...award, fulfilled: false },
    ])
    expect(await json(`${commissions}?filters[paid]=yes`)).toEqual([cash])
    expect(await json("/__admin/webhooks/events")).toMatchObject({
      events: [{ type: "commission.updated" }],
    })
    const ids = []
    for (let i = 0; i < 6; i++) ids.push((await seed("points")).id)
    const batch = await json<{ id: number }>(path, { ids }, 202)
    const before = await snapshot()
    server.runtime.clock.advance(1000)
    expect(await json(`${commissions}?filters[fulfilled]=no`)).toHaveLength(7)
    const after = await snapshot()
    await restore(before)
    expect(await json(`/v2/company/batch_processes/${batch.id}`)).toEqual(batch)
    expect(await json(`${commissions}?filters[fulfilled]=yes`)).toHaveLength(6)
    await restore(after)
    expect(await json(`${commissions}?filters[fulfilled]=yes`)).toEqual([])
    expect(await json(`/v2/company/batch_processes/${batch.id}`)).toMatchObject({
      status: "completed",
      processed_count: 6,
    })
  })

  test("seeded payouts reconcile across filters, periods, due dates, grouped pages and reset", async () => {
    const a = await promoter("alice@example.test")
    const b = await promoter("bob@example.test")
    const fixture = {
      promoter_id: a.id,
      campaign_id: a.promoter_campaigns[0].campaign_id,
      amount: 100,
      period_start: "2026-09-01",
      period_end: "2026-09-30",
      due_date: "2026-10-04",
    }
    for (const invalid of [
      { amount: -1 },
      { campaign_id: -1 },
      { promoter_id: 123 },
      { status: "paid" },
      { period_end: "2026-09-31" },
      { due_date: "2026-09-01" },
    ])
      await json("/__admin/payouts", { ...fixture, ...invalid }, 400)
    expect(await json(payouts)).toEqual([])
    await json(`${payouts}?filters[period_start][from]=no`, undefined, 422)
    await json(`${payouts}?filters[status]=bad`, undefined, 422)
    await json(`${payouts}?page=0`, undefined, 422)
    const first = await json<{ id: number }>("/__admin/payouts", fixture, 201)
    const second = await json<{ id: number }>(
      "/__admin/payouts",
      { ...fixture, promoter_id: b.id, amount: 300, due_date: "2026-10-12" },
      201,
    )
    const paid = await json<{ id: number }>(
      "/__admin/payouts",
      { ...fixture, amount: 500, status: "completed" },
      201,
    )
    expect(await json(payouts, undefined, 200, "other")).toEqual([])
    expect(
      await json(`${payouts}?filters[status]=pending&sorting[amount]=asc&page=2&per_page=1`),
    ).toEqual([second])
    expect(
      await json(`${payouts}?filters[promoter_id]=${a.id}&filters[period_end][to]=2026-09-30`),
    ).toEqual([paid, first])
    expect(await json(`${payouts}/stats`)).toMatchObject({
      data: {
        by_status: {
          completed: { amounts: { cash: 500 } },
          pending: { promoters_count: 2, total_incl_tax: 400 },
        },
        by_paid_period: [{ promoters_count: 1, total_incl_tax: 500 }],
        by_payout_method: { not_set: { total_incl_tax: 900 } },
      },
    })
    expect(await json(`${payouts}/stats?filters[campaign_id]=999`)).toMatchObject({
      data: { by_status: {}, by_paid_period: [] },
    })
    expect(await json(`${payouts}/due_stats`)).toMatchObject({
      data: {
        next: { total_incl_tax: 400, due_date: "2026-10-04" },
        overdue: { total_incl_tax: 0 },
      },
    })
    server.runtime.clock.advance(86400000)
    expect(await json(`${payouts}/due_stats`)).toMatchObject({
      data: {
        next: { total_incl_tax: 300, due_date: "2026-10-12" },
        overdue: { total_incl_tax: 100 },
        custom: { total_incl_tax: 400 },
      },
    })
    expect(await json(`${payouts}?filters[due_period]=overdue`)).toEqual([first])
    expect(await json(`${payouts}/group_by_promoters?per_page=1`)).toMatchObject({
      meta: { promoters_count: 2, total: 900 },
      data: [{ promoter: { id: a.id }, amount: 600, payout_ids: [paid.id, first.id] }],
    })
    expect(await json(`${payouts}/group_by_promoters?filters[status]=pending&q=BOB`)).toMatchObject(
      {
        meta: { promoters_count: 1, total: 300 },
        data: [{ promoter: { id: b.id }, amount: 300, payouts: [second] }],
      },
    )
    const initial = await snapshot()
    await json("/__admin/payouts", { ...fixture, amount: 99 }, 201)
    expect(await json(payouts)).toHaveLength(4)
    await restore(initial)
    expect(await json(payouts)).toEqual([paid, second, first])
    await json("/__admin/reset", {})
    expect(await json(payouts)).toEqual([])
    expect(await json(`${payouts}/due_stats`)).toMatchObject({
      data: { custom: { total_incl_tax: 0 } },
    })
  })
})
