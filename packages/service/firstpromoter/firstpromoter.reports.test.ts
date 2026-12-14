import { expect, test } from "bun:test"
import { createServer } from "./src/server.js"

const windowQuery = "start_date=2026-12-06T00:00:00Z&end_date=2026-12-08T12:00:00Z"
const base = "/v2/company/promoters"

test("served charts reconcile repeated sales across a UTC week boundary and isolate promoters", async () => {
  const server = await createServer()
  try {
    const { clock } = server.runtime
    clock.freeze()
    clock.set(Date.parse("2026-12-05T23:59:59Z"))
    const send = async (path: string, body?: unknown, status = 200) => {
      const response = await fetch(server.url + path, {
        headers: {
          authorization: "Bearer fixture",
          "account-id": "fixture",
          "content-type": "application/json",
        },
        ...(body === undefined ? {} : { method: "POST", body: JSON.stringify(body) }),
      })
      expect(response.status).toBe(status)
      return response.json()
    }
    const promoter = await send(base, { email: "partner@example.test" })
    const other = await send(base, { email: "other@example.test" })
    const root = `${base}/${promoter.id}/`
    const click = (p: typeof promoter, source: string, url: string) =>
      send("/__admin/clicks", { ref_token: p.promoter_campaigns[0].ref_token, source, url }, 201)
    const a = "https://example.test/a",
      b = "https://example.test/b"
    const sources = `${root}traffic_sources_report?columns=clicks_count&group_by=day&${windowQuery}`
    const urls = `${root}urls_report?columns=clicks_count&group_by=day&${windowQuery}`
    await click(promoter, "before", a)
    clock.set(Date.parse("2026-12-06T00:00:00Z"))
    await click(other, "other", b)
    expect(await send(sources)).toEqual([])
    const { tid } = await click(promoter, "search", a)
    await click(promoter, "mail", a)
    const email = "customer@example.test"
    await send("/v2/track/signup", { email, tid })
    const sale = { email, event_id: "first", amount: 10000 }
    await send("/v2/track/sale", sale)
    await send("/v2/track/sale", sale, 409)
    clock.set(Date.parse("2026-12-08T12:00:00Z"))
    await click(promoter, "search", b)
    await send("/v2/track/sale", { email, event_id: "second", amount: 2500 })
    clock.set(Date.parse("2026-12-08T12:00:01Z"))
    await click(promoter, "after", b)
    const chart = `${root}chart_data?period_from=2026-12-06&period_to=2026-12-08&selection=`
    expect(await send(`${chart}revenue`)).toEqual({
      period_from: "2026-12-06",
      period_to: "2026-12-08",
      selection: "revenue",
      group_by: "day",
      selection_items: [
        ["2026-12-06", 10000],
        ["2026-12-07", 0],
        ["2026-12-08", 2500],
      ],
    })
    expect((await send(`${chart}customers`)).selection_items).toEqual([
      ["2026-12-06", 1],
      ["2026-12-07", 0],
      ["2026-12-08", 0],
    ])
    const overview = `${root}overview_report?columns=sales_count&columns=revenue_amount&columns=clicks_count&${windowQuery}&group_by=`
    expect(await send(`${overview}week`)).toEqual([
      {
        period: "2026-11-30",
        id: "2026-11-30",
        data: { sales_count: 1, revenue_amount: 10000, clicks_count: 2 },
      },
      {
        period: "2026-12-07",
        id: "2026-12-07",
        data: { sales_count: 1, revenue_amount: 2500, clicks_count: 1 },
      },
    ])
    expect((await send(`${overview}day`))[1].data).toEqual({
      sales_count: 0,
      revenue_amount: 0,
      clicks_count: 0,
    })
    expect(await send(`${sources}&sorting[clicks_count]=desc`)).toMatchObject([
      {
        source: "search",
        data: { clicks_count: 2 },
        sub_data: [
          { period: "2026-12-06", data: { clicks_count: 1 } },
          { period: "2026-12-08", data: { clicks_count: 1 } },
        ],
      },
      { source: "mail", data: { clicks_count: 1 } },
    ])
    expect(await send(`${urls}&sorting[clicks_count]=desc`)).toMatchObject([
      { url: a, data: { clicks_count: 2 } },
      { url: b, data: { clicks_count: 1 } },
    ])
    expect(await send(`${sources}&q=MAIL&limit=1`)).toMatchObject([{ source: "mail" }])
    expect(
      await send(`${sources}&limit=1&sorting[clicks_count]=desc&columns=revenue_amount`),
    ).toMatchObject([{ source: "search", data: { clicks_count: 2, revenue_amount: 12500 } }])
    expect(await send(`${urls}&q=/b`)).toMatchObject([{ url: b, data: { clicks_count: 1 } }])
    for (const path of [
      `${sources}&limit=0`,
      `${chart}invalid`,
      `${overview}hour`,
      `${overview.replace("12-06", "02-30")}day`,
      `${root}urls_report`,
      `${sources}&sorting[clicks_count]=bad`,
    ])
      await send(path, undefined, 422)
    await send(
      "/__admin/clicks",
      { ref_token: promoter.promoter_campaigns[0].ref_token, url: "invalid" },
      400,
    )
    await send(
      "/__admin/clicks",
      { ref_token: promoter.promoter_campaigns[0].ref_token, source: 23 },
      400,
    )
    await send(`${base}/123/chart_data`, undefined, 404)
    expect((await fetch(server.url + sources)).status).toBe(401)
  } finally {
    await server.close()
  }
})
