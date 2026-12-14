import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

const path = "/v2/company/promoters"
type Promoter = {
  id: number
  promoter_campaigns: [{ id: number; ref_token: string; ref_link: string }]
}

describe("FirstPromoter v2 promoter management over HTTP", () => {
  let runtime: ReturnType<typeof createRuntime>
  let server: ReturnType<typeof Bun.serve>
  beforeEach(() => {
    runtime = createRuntime()
    runtime.clock.freeze()
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => runtime.fetch(request),
    })
  })
  afterEach(() => server.stop(true))
  async function request<T = unknown>(
    route: string,
    body?: unknown,
    status = 200,
    method = body === undefined ? "GET" : "POST",
  ) {
    const response = await fetch(new URL(route, server.url), {
      method,
      headers: {
        "content-type": "application/json",
        authorization: "Bearer fixture",
        "account-id": "fixture",
        "x-api-key": "fixture",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    expect(response.status).toBe(status)
    return (await response.json()) as T
  }
  const create = (name: string, cust_id = name) =>
    request<Promoter>(path, {
      email: `${name}@example.test`,
      cust_id,
      profile: { first_name: name, last_name: "Tester" },
    })
  const ids = async (query = "") =>
    (await request<{ data: Promoter[] }>(`${path}?${query}`)).data.map((row) => row.id)

  test("search intersects repeated IDs before paging and excludes archived matches", async () => {
    const a = await create("one")
    const b = await create("two")
    const c = await create("three")
    for (const search of ["TWO@example.test", "two tester", b.promoter_campaigns[0].ref_token]) {
      expect(await ids(`q=${encodeURIComponent(search)}&per_page=1`)).toEqual([b.id])
    }
    expect(await ids("q=absent")).toEqual([])
    const selection = `ids%5B%5D=${b.id}&ids[]=${c.id}&ids[]=${b.id}`
    expect(await ids(`${selection}&per_page=1&page=2`)).toEqual([c.id])
    expect(await ids(`${selection}&q=one`)).toEqual([])
    await request(`${path}/archive`, { ids: [b.id] })
    expect(await ids()).toEqual([a.id, c.id])
    expect(await ids(selection)).toEqual([c.id])
    expect(await ids("filters%5Barchived%5D=true&q=two")).toEqual([b.id])
    expect(await ids("archived=yes")).toEqual([b.id])
    for (const query of [
      "ids[]=bogus",
      "filters[archived]=maybe",
      "sorting[clicks_count]=up",
      "sorting[missing]=desc",
    ]) {
      await request(`${path}?${query}`, undefined, 422)
    }
  })

  test("rankings use current tracked performance before slicing, with stable ties", async () => {
    const a = await create("first")
    runtime.clock.advance(100)
    const b = await create("second")
    runtime.clock.advance(100)
    const c = await create("third")
    await request("/__admin/clicks", { ref_token: c.promoter_campaigns[0].ref_token }, 201)
    await request("/v2/track/signup", { email: "buyer@example.test", promoter_id: c.id })
    await request("/v2/track/sale", {
      email: "buyer@example.test",
      event_id: "sale",
      amount: 10000,
    })
    for (const key of ["clicks_count", "referrals_count", "customers_count", "revenue_amount"]) {
      expect(await ids(`sorting[${key}]=asc`)).toEqual([a.id, b.id, c.id])
      expect(await ids(`${key}=desc`)).toEqual([c.id, a.id, b.id])
      for (const [i, expected] of [c.id, a.id, b.id].entries()) {
        expect(await ids(`sorting[${key}]=desc&per_page=1&page=${i + 1}`)).toEqual([expected])
      }
    }
    expect(await ids("sorting[joined_at]=desc")).toEqual([c.id, b.id, a.id])
  })

  test("restore keeps identity and attribution and reports conflicts and missing IDs", async () => {
    const p = await create("partner")
    const a = await create("reused")
    const b = await create("original")
    await request("/v2/track/signup", { email: "lead@example.test", promoter_id: p.id })
    await request("/v2/track/sale", { email: "lead@example.test", event_id: "sale", amount: 10000 })
    await request(`${path}/archive`, { ids: [p.id, a.id, b.id] })
    await create("REUSED", "other")
    await create("replacement", "original")
    for (const body of [{}, { ids: [] }, { ids: ["bad"] }])
      await request(`${path}/restore`, body, 422)
    expect(await request(`${path}/restore`, { ids: [p.id, p.id, a.id, b.id, 999] })).toMatchObject({
      status: "completed",
      processed_count: 1,
      failed_count: 3,
      processing_errors: [
        expect.stringContaining("email"),
        expect.stringContaining("cust_id"),
        expect.stringContaining("not found"),
      ],
    })
    expect(await request(`${path}/${p.id}`)).toMatchObject({
      id: p.id,
      archived_at: null,
      state: "accepted",
      promoter_campaigns: p.promoter_campaigns.map(({ id, ref_token }) =>
        expect.objectContaining({ id, ref_token }),
      ),
      stats: { referrals_count: 1, sales_count: 1, revenue_amount: 10000 },
    })
    await request(`${path}/restore`, { ids: [p.id] })
    expect(await ids("q=partner")).toEqual([p.id])
    expect(await ids("filters[archived]=true")).toEqual([a.id, b.id])
  })

  test("large restores settle on the fixture clock, including after snapshot restore", async () => {
    const selected = []
    for (let i = 0; i < 6; i++) selected.push((await create(`async${i}`)).id)
    for (const group of [selected.slice(0, 3), selected.slice(3)])
      await request(`${path}/archive`, { ids: group })
    const batch = await request<{ id: number; status: string }>(
      `${path}/restore`,
      { ids: selected },
      202,
    )
    expect(batch.status).toBe("pending")
    const detail = `/v2/company/batch_processes/${batch.id}`
    runtime.clock.advance(500)
    expect(await request(detail)).toMatchObject({ status: "in_progress" })
    expect(await ids()).toEqual([])
    const snapshot = await request<{ id: string }>("/__admin/snapshots", {}, 201)
    runtime.clock.advance(500)
    expect(await request(detail)).toMatchObject({ status: "completed", processed_count: 6 })
    expect(await ids()).toEqual(selected)
    await request(`/__admin/snapshots/${snapshot.id}/restore`, {})
    runtime.clock.advance(1000)
    expect(await ids()).toEqual(selected)
  })

  test("campaign and custom links reflect the current website and token, isolated by enrollment", async () => {
    const a = await create("links")
    const b = await create("other")
    const route = `${path}/${a.id}/referral_links`
    const [first] = a.promoter_campaigns
    expect(await request<unknown[]>(route)).toEqual([
      expect.objectContaining({
        id: null,
        url: first.ref_link,
        source: "campaign",
        is_default: true,
        campaign: expect.objectContaining({ id: "1" }),
      }),
    ])
    await request(`${path}/123/referral_links`, undefined, 404)
    const seed = {
      promoter_campaign_id: first.id,
      name: "Blog",
      url: "https://landing.example/blog?src=test#post",
      sub_id: "blog",
    }
    await request("/__admin/referral-links", { ...seed, url: "invalid" }, 400)
    await request("/__admin/referral-links", { ...seed, promoter_campaign_id: 123 }, 400)
    const link = await request<{ id: string }>("/__admin/referral-links", seed, 201)
    await request("/__admin/settings", { website: "https://new.example/home?lang=en" }, 200, "PUT")
    await request(`/v1/promoters/update?id=${a.id}&new_ref_id=changed`, {}, 200, "PUT")
    expect(await request<unknown[]>(route)).toEqual([
      expect.objectContaining({ url: "https://new.example/home?lang=en&fpr=changed" }),
      expect.objectContaining({
        id: link.id,
        name: "Blog",
        source: "promoter",
        is_default: false,
        sub_id: "blog",
        url: "https://landing.example/blog?src=test&fpr=changed&sub_id=blog#post",
      }),
    ])
    expect(await request(`${path}/${b.id}/referral_links`)).toHaveLength(1)
  })
})
