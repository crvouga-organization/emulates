import { describe, expect, test } from "bun:test"
import { createClock } from "@crvouga/emulates-service"
import { createRuntime, META_PRESETS } from "./src/index.js"
import { createServer } from "./src/server.js"
import {
  type ConversionEvent,
  type Fetch,
  getMarketingObject,
  listInsights,
  MetaGraphError,
  sendConversionEvents,
} from "./test/consumer.js"

const API = "http://meta.mock"
const TOKEN = "meta_test_token"
const NOW = Date.UTC(2026, 0, 4, 12) / 1000
const HASH = "a".repeat(64)

const event = (patch: Partial<ConversionEvent> = {}): ConversionEvent => ({
  event_name: "Purchase",
  event_time: NOW,
  event_id: "order_42",
  action_source: "website",
  event_source_url: "https://example.test/checkout",
  user_data: { em: [HASH], external_id: [HASH], fbc: "fb.1.1760000000000.synthetic" },
  custom_data: { currency: "USD", value: 42 },
  ...patch,
})

const harness = () => {
  const runtime = createRuntime({ clock: createClock(() => NOW * 1000) })
  const fetchImpl = (input: string, init?: RequestInit) => runtime.fetch(new Request(input, init))
  const send = (events: ConversionEvent[], accessToken = TOKEN) =>
    sendConversionEvents({
      baseUrl: API,
      pixelId: "pixel_emulates",
      accessToken,
      events,
      testEventCode: "TEST42",
      fetchImpl,
    })
  return { runtime, fetchImpl, send }
}

describe("Meta acceptance", () => {
  test("CAPI preserves purchase event fields and deduplicates event_id", async () => {
    const { runtime, send } = harness()
    expect(await send([event()])).toMatchObject({ events_received: 1, messages: [] })
    expect(await send([event()])).toMatchObject({ events_received: 1, messages: [] })
    expect(runtime.instance().events()).toHaveLength(1)
    expect(runtime.instance().events()[0]).toMatchObject({
      pixelId: "pixel_emulates",
      event_name: "Purchase",
      event_id: "order_42",
      action_source: "website",
      user_data: { em: [HASH], fbc: "fb.1.1760000000000.synthetic" },
      custom_data: { currency: "USD", value: 42 },
      test_event_code: "TEST42",
    })
  })

  test("event age, hashes, auth, rate limits, and partial batches use Graph envelopes", async () => {
    const { runtime, send } = harness()
    await expect(send([event({ event_time: NOW - 604_801 })])).rejects.toMatchObject({
      status: 400,
      code: 100,
    })
    await expect(send([event({ user_data: { em: ["not-hashed"] } })])).rejects.toBeInstanceOf(
      MetaGraphError,
    )
    await runtime.fetch(
      new Request(`${API}/__admin/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ accessTokens: [TOKEN] }),
      }),
    )
    await expect(send([event()], "wrong")).rejects.toMatchObject({ status: 401, code: 190 })
    runtime.applyPreset("rate_limited", "default", { count: 1 })
    await expect(send([event({ event_id: "limited" })])).rejects.toMatchObject({
      status: 429,
      transient: true,
    })
    runtime.applyPreset("partial_event_acceptance", "default", { count: 1 })
    const partial = await send([event({ event_id: "first" }), event({ event_id: "second" })])
    expect(partial.events_received).toBe(1)
    expect(partial.messages).toHaveLength(1)
  })

  test("ambiguous timeout persists once and retry deduplicates", async () => {
    const { runtime, send } = harness()
    runtime.applyPreset("accepted_then_drop", "default", { count: 1 })
    await expect(send([event()])).rejects.toBeInstanceOf(TypeError)
    expect(runtime.instance().events()).toHaveLength(1)
    await send([event()])
    expect(runtime.instance().events()).toHaveLength(1)
  })

  test("insights filter inclusively, paginate, and include requested breakdowns", async () => {
    const { fetchImpl } = harness()
    const first = await listInsights({
      baseUrl: API,
      accountId: "act_emulates",
      accessToken: TOKEN,
      since: "2026-01-01",
      until: "2026-01-03",
      limit: 2,
      breakdowns: ["country"],
      fetchImpl,
    })
    expect(first.data).toHaveLength(2)
    expect(first.data[0]).toMatchObject({ date_start: "2026-01-01", country: "US" })
    expect(first.paging.next).toContain("after=2")
    const second = await listInsights({
      baseUrl: API,
      accountId: "act_emulates",
      accessToken: TOKEN,
      since: "2026-01-01",
      until: "2026-01-03",
      limit: 2,
      after: first.paging.cursors.after,
      fetchImpl,
    })
    expect(second.data.map((row) => row.date_start)).toEqual(["2026-01-03"])
  })

  // Issue #764: the remaining Insights parameters and rate-limit envelopes. Best guess from
  // Meta's Insights and Graph error documentation, not oracle-verified.
  const insights = async (fetchImpl: Fetch, query: Record<string, string>) => {
    const response = await fetchImpl(
      `${API}/v26.0/act_emulates/insights?${new URLSearchParams({ access_token: TOKEN, ...query })}`,
    )
    return {
      status: response.status,
      body: (await response.json()) as {
        data: Array<Record<string, unknown>>
        paging: { cursors: { after: string }; next?: string }
        error?: { code: number; type: string }
      },
    }
  }
  const window = JSON.stringify({ since: "2026-01-01", until: "2026-01-03" })

  test("insights roll up by level and time_increment and return only the requested fields", async () => {
    const { fetchImpl } = harness()
    const total = await insights(fetchImpl, {
      level: "account",
      time_increment: "all_days",
      time_range: window,
      fields: "account_id,spend,impressions,actions,website_purchase_roas",
    })
    expect(total.status).toBe(200)
    expect(total.body.data).toEqual([
      {
        account_id: "act_emulates",
        spend: "75",
        impressions: "600",
        actions: [{ action_type: "purchase", value: "6" }],
        website_purchase_roas: [{ action_type: "purchase", value: "4" }],
        date_start: "2026-01-01",
        date_stop: "2026-01-03",
      },
    ])
    const twoDay = await insights(fetchImpl, {
      level: "ad",
      time_increment: "2",
      time_range: window,
      fields: "ad_id,ad_name,adset_id,clicks",
    })
    expect(twoDay.body.data).toEqual([
      {
        adset_id: "set_emulates",
        ad_id: "ad_emulates",
        ad_name: "Synthetic creative",
        date_start: "2026-01-01",
        date_stop: "2026-01-02",
        clicks: "30",
      },
      {
        adset_id: "set_emulates",
        ad_id: "ad_emulates",
        ad_name: "Synthetic creative",
        date_start: "2026-01-03",
        date_stop: "2026-01-03",
        clicks: "30",
      },
    ])
    const daily = await insights(fetchImpl, {
      level: "campaign",
      time_increment: "1",
      time_range: window,
      fields: "campaign_id,spend",
      limit: "1",
    })
    expect(daily.body.data).toEqual([
      {
        campaign_id: "cmp_emulates",
        spend: "12.5",
        date_start: "2026-01-01",
        date_stop: "2026-01-01",
      },
    ])
    expect(daily.body.paging.cursors.after).toBe("1")
    expect(daily.body.paging.next).toContain("after=1")
    expect(daily.body.paging.next).toContain("time_increment=1")
  })

  test("invalid level, time_increment and fields answer Graph error 100", async () => {
    const { fetchImpl } = harness()
    for (const query of [
      { level: "creative" },
      { time_increment: "91" },
      { fields: "spend,reach" },
    ]) {
      const result = await insights(fetchImpl, query)
      expect(result.status).toBe(400)
      expect(result.body.error).toMatchObject({ code: 100 })
    }
  })

  test("CAPI rejects an event without event_time or user_data", async () => {
    const { runtime, send } = harness()
    const { event_time: _time, ...noTime } = event({ event_id: "no_time" })
    const { user_data: _user, ...noUser } = event({ event_id: "no_user" })
    for (const invalid of [noTime, noUser]) {
      await expect(send([invalid as ConversionEvent])).rejects.toMatchObject({
        status: 400,
        code: 100,
      })
    }
    expect(runtime.instance().events()).toHaveLength(0)
  })

  test("rate-limit presets answer codes 17 and 80004 and an expired token carries its subcode", async () => {
    const { runtime, fetchImpl } = harness()
    const read = async () =>
      (await (await fetchImpl(`${API}/v26.0/cmp_emulates?access_token=${TOKEN}`)).json()) as {
        error: Record<string, unknown>
      }
    runtime.applyPreset("user_request_limit", "default", { count: 1 })
    expect((await read()).error).toMatchObject({
      type: "OAuthException",
      code: 17,
      error_subcode: 2446079,
      fbtrace_id: expect.any(String),
    })
    runtime.applyPreset("ad_account_rate_limit", "default", { count: 1 })
    expect((await read()).error).toMatchObject({ code: 80004, error_subcode: 2446079 })
    runtime.applyPreset("expired_token", "default", { count: 1 })
    expect((await read()).error).toMatchObject({
      type: "OAuthException",
      code: 190,
      error_subcode: 463,
    })
  })

  test("campaign reads and namespaces are isolated", async () => {
    const { runtime, fetchImpl, send } = harness()
    expect(
      await getMarketingObject({
        baseUrl: API,
        id: "cmp_emulates",
        accessToken: TOKEN,
        fetchImpl,
      }),
    ).toMatchObject({ id: "cmp_emulates", status: "ACTIVE" })
    const namespaced = (namespace: string, id: string) =>
      runtime.fetch(
        new Request(`${API}/v26.0/pixel_emulates/events?access_token=${TOKEN}`, {
          method: "POST",
          headers: { "content-type": "application/json", "x-emulates-namespace": namespace },
          body: JSON.stringify({ data: [event({ event_id: id })] }),
        }),
      )
    await namespaced("a", "a1")
    await namespaced("b", "b1")
    expect(
      runtime
        .instance("a")
        .events()
        .map((entry) => entry.event_id),
    ).toEqual(["a1"])
    expect(
      runtime
        .instance("b")
        .events()
        .map((entry) => entry.event_id),
    ).toEqual(["b1"])
    expect(runtime.instance().events()).toHaveLength(0)
    await send([event({ event_id: "default" })])
    expect(runtime.instance().events()).toHaveLength(1)
  })

  test("presets are registered and the served Node adapter accepts plain fetch", async () => {
    expect(Object.keys(META_PRESETS)).toEqual(
      expect.arrayContaining([
        "expired_token",
        "rate_limited",
        "server_error",
        "accepted_then_drop",
        "user_request_limit",
        "ad_account_rate_limit",
      ]),
    )
    const server = await createServer({ clock: createClock(() => NOW * 1000) })
    try {
      const response = await sendConversionEvents({
        baseUrl: server.url,
        pixelId: "pixel_emulates",
        accessToken: TOKEN,
        events: [event()],
        fetchImpl: fetch,
      })
      expect(response.events_received).toBe(1)
      expect((await fetch(`${server.url}/__admin/health`)).headers.get("x-emulates")).toMatch(
        /^meta@/,
      )
    } finally {
      await server.close()
    }
  })

  // Issue #1311: Meta Pixel (fbevents.js, /tr GET/POST beacons, consent queue, and
  // browser + server 48-hour deduplication).
  type FbqFn = ((...args: unknown[]) => void) & {
    callMethod?: (...args: unknown[]) => void
    queue: unknown[]
    push: unknown
    loaded: boolean
    version: string
  }

  const createBrowserEnv = (fetchImpl: Fetch, href = "https://shop.example.test/checkout") => {
    const inflight: Array<Promise<Response>> = []
    const trackedFetch = (input: string, init?: RequestInit) => {
      const promise = fetchImpl(input, init)
      inflight.push(promise)
      return promise
    }
    const win: Record<string, unknown> = {
      location: { href },
      fetch: trackedFetch,
    }
    const doc = { location: { href } }
    const installSnippetStub = (): FbqFn => {
      const fbq = function (this: unknown, ...args: unknown[]) {
        if (fbq.callMethod) return fbq.callMethod.apply(fbq, args)
        fbq.queue.push(args)
      } as FbqFn
      fbq.push = fbq
      fbq.loaded = true
      fbq.version = "2.0"
      fbq.queue = []
      win.fbq = fbq
      win._fbq = fbq
      return fbq
    }
    const loadFbevents = async () => {
      const res = await fetchImpl(`${API}/en_US/fbevents.js`)
      expect(res.status).toBe(200)
      expect(res.headers.get("content-type")).toContain("application/javascript")
      const script = await res.text()
      new Function("window", "document", "fetch", script)(win, doc, trackedFetch)
      return win.fbq as FbqFn
    }
    const flush = async () => {
      while (inflight.length > 0) {
        const batch = inflight.splice(0, inflight.length)
        await Promise.all(batch)
      }
    }
    return { win, installSnippetStub, loadFbevents, flush }
  }

  test("Meta Pixel fbevents.js records init + track PageView without OAuth token", async () => {
    const { runtime, fetchImpl } = harness()
    const browser = createBrowserEnv(fetchImpl)
    const fbq = await browser.loadFbevents()
    fbq("init", "pixel_browser_1")
    fbq("track", "PageView")
    await browser.flush()

    const events = runtime.instance().events()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      pixelId: "pixel_browser_1",
      source: "browser",
      event_name: "PageView",
      action_source: "website",
      event_source_url: "https://shop.example.test/checkout",
    })
  })

  test("Meta Pixel drains pre-load fbq.queue once in order after fbevents.js loads", async () => {
    const { runtime, fetchImpl } = harness()
    const browser = createBrowserEnv(fetchImpl)
    const stub = browser.installSnippetStub()
    stub("init", "pixel_q")
    stub("track", "PageView")
    stub("track", "ViewContent", { content_name: "Widget" }, { eventID: "vc_1" })
    expect(runtime.instance().events()).toHaveLength(0)

    const fbq = await browser.loadFbevents()
    await browser.flush()
    expect(fbq.queue).toHaveLength(0)
    expect(
      runtime
        .instance()
        .events()
        .map((e) => e.event_name),
    ).toEqual(["PageView", "ViewContent"])

    // Subsequent calls execute directly without re-sending queued events.
    fbq("track", "AddToCart", { value: 9.5, currency: "USD" })
    await browser.flush()
    expect(
      runtime
        .instance()
        .events()
        .map((e) => e.event_name),
    ).toEqual(["PageView", "ViewContent", "AddToCart"])
  })

  test("Meta Pixel track records custom_data value, currency, and eventID", async () => {
    const { runtime, fetchImpl } = harness()
    const browser = createBrowserEnv(fetchImpl)
    const fbq = await browser.loadFbevents()
    fbq("init", "pixel_purchase")
    fbq("track", "Purchase", { value: 12, currency: "USD" }, { eventID: "e1" })
    await browser.flush()

    const events = runtime.instance().events()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      pixelId: "pixel_purchase",
      source: "browser",
      event_name: "Purchase",
      event_id: "e1",
      custom_data: { value: 12, currency: "USD" },
    })
  })

  test("Meta Pixel trackCustom, trackSingle, and trackSingleCustom target the right pixels", async () => {
    const { runtime, fetchImpl } = harness()
    const browser = createBrowserEnv(fetchImpl)
    const fbq = await browser.loadFbevents()
    fbq("init", "pixel_a")
    fbq("init", "pixel_b")
    fbq("trackCustom", "SignupCompleted", { plan: "pro" })
    fbq("trackSingle", "pixel_a", "Lead", { value: 5 }, { eventID: "lead_1" })
    fbq("trackSingleCustom", "pixel_b", "SpecialStep", { step: 2 })
    await browser.flush()

    const recorded = runtime
      .instance()
      .events()
      .map((e) => ({
        pixelId: e.pixelId,
        event_name: e.event_name,
        event_id: e.event_id,
        custom_data: e.custom_data,
      }))
    expect(recorded).toEqual([
      {
        pixelId: "pixel_a",
        event_name: "SignupCompleted",
        event_id: null,
        custom_data: { plan: "pro" },
      },
      {
        pixelId: "pixel_b",
        event_name: "SignupCompleted",
        event_id: null,
        custom_data: { plan: "pro" },
      },
      {
        pixelId: "pixel_a",
        event_name: "Lead",
        event_id: "lead_1",
        custom_data: { value: 5 },
      },
      {
        pixelId: "pixel_b",
        event_name: "SpecialStep",
        event_id: null,
        custom_data: { step: 2 },
      },
    ])
  })

  test("GET /tr?noscript=1 returns a 1x1 GIF and records the event; POST /tr accepts form and JSON", async () => {
    const { runtime, fetchImpl } = harness()
    const gifRes = await fetchImpl(`${API}/tr?id=pixel_img&ev=PageView&noscript=1`)
    expect(gifRes.status).toBe(200)
    expect(gifRes.headers.get("content-type")).toBe("image/gif")
    const bytes = new Uint8Array(await gifRes.arrayBuffer())
    expect(new TextDecoder().decode(bytes.slice(0, 6))).toBe("GIF89a")

    const postForm = await fetchImpl(`${API}/tr`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        id: "pixel_img",
        ev: "Purchase",
        eid: "p_form",
        "cd[value]": "25",
        "cd[currency]": "EUR",
        dl: "https://shop.example.test/thanks",
      }).toString(),
    })
    expect(postForm.status).toBe(200)

    const formData = new FormData()
    formData.set("id", "pixel_img")
    formData.set("ev", "AddToCart")
    formData.set("eid", "p_multipart")
    formData.set("cd[value]", "7.5")
    const postMultipart = await fetchImpl(`${API}/tr`, {
      method: "POST",
      body: formData,
    })
    expect(postMultipart.status).toBe(200)

    const events = runtime.instance().events()
    expect(events).toHaveLength(3)
    expect(events[0]).toMatchObject({
      pixelId: "pixel_img",
      source: "browser",
      event_name: "PageView",
    })
    expect(events[1]).toMatchObject({
      pixelId: "pixel_img",
      source: "browser",
      event_name: "Purchase",
      event_id: "p_form",
      custom_data: { value: 25, currency: "EUR" },
      event_source_url: "https://shop.example.test/thanks",
    })
    expect(events[2]).toMatchObject({
      pixelId: "pixel_img",
      source: "browser",
      event_name: "AddToCart",
      event_id: "p_multipart",
      custom_data: { value: 7.5 },
    })
  })

  test("browser + CAPI deduplication merges matching pixel, name, and event_id within 48h", async () => {
    const { runtime, fetchImpl, send } = harness()
    const browser = createBrowserEnv(fetchImpl)
    const fbq = await browser.loadFbevents()
    fbq("init", "pixel_emulates")
    // Browser Purchase e1 at NOW
    fbq("track", "Purchase", { value: 12, currency: "USD" }, { eventID: "e1" })
    // Browser Purchase e2 (different event_id)
    fbq("track", "Purchase", { value: 15, currency: "USD" }, { eventID: "e2" })
    // Browser AddToCart e3 (different name than server Purchase e3)
    fbq("track", "AddToCart", { value: 20, currency: "USD" }, { eventID: "e3" })
    await browser.flush()

    // Server Purchase e1 within 48h (1 hour later) -> deduplicates with browser e1
    // Server Purchase e4 (different id) -> separate
    // Server Purchase e3 (different name from browser AddToCart e3) -> separate
    // Server Purchase e1_old (>48h earlier) -> separate from browser e1_old
    await fetchImpl(`${API}/tr?id=pixel_emulates&ev=Purchase&eid=e_old&ts=${NOW - 48 * 3600 - 10}`)
    await send([
      event({ event_name: "Purchase", event_id: "e1", event_time: NOW - 3600 }),
      event({ event_name: "Purchase", event_id: "e4", event_time: NOW }),
      event({ event_name: "Purchase", event_id: "e3", event_time: NOW }),
      event({ event_name: "Purchase", event_id: "e_old", event_time: NOW }),
    ])

    const adminEventsRes = await runtime.fetch(new Request(`${API}/__admin/events`))
    expect(adminEventsRes.status).toBe(200)
    const adminBody = (await adminEventsRes.json()) as {
      data: Array<{ source: string; event_name: string; event_id: string | null }>
      deduplicated: Array<{
        pixelId: string
        event_name: string
        event_id: string | null
        sources: string[]
        count: number
      }>
    }
    // 4 browser events + 4 server events = 8 raw received events
    expect(adminBody.data).toHaveLength(8)
    expect(adminBody.data.filter((e) => e.source === "browser")).toHaveLength(4)
    expect(adminBody.data.filter((e) => e.source === "server")).toHaveLength(4)

    // Only e1 merges (browser + server within 48h) -> 7 deduplicated events
    expect(adminBody.deduplicated).toHaveLength(7)
    const mergedE1 = adminBody.deduplicated.find((e) => e.event_id === "e1")
    expect(mergedE1).toMatchObject({
      pixelId: "pixel_emulates",
      event_name: "Purchase",
      event_id: "e1",
      sources: ["browser", "server"],
      count: 2,
    })

    // Different names with same event_id ("e3") count twice
    const e3Groups = adminBody.deduplicated.filter((e) => e.event_id === "e3")
    expect(e3Groups).toHaveLength(2)
    expect(e3Groups.map((g) => g.event_name).sort()).toEqual(["AddToCart", "Purchase"])

    // Outside 48h window ("e_old") counts twice
    const oldGroups = adminBody.deduplicated.filter((e) => e.event_id === "e_old")
    expect(oldGroups).toHaveLength(2)

    // Dedicated admin deduplicated endpoint matches
    const dedupRes = await runtime.fetch(new Request(`${API}/__admin/events/deduplicated`))
    expect(dedupRes.status).toBe(200)
    const dedupBody = (await dedupRes.json()) as { data: unknown[] }
    expect(dedupBody.data).toHaveLength(7)
  })

  test("Meta Pixel consent revoke holds events until consent grant is called", async () => {
    const { runtime, fetchImpl } = harness()
    const browser = createBrowserEnv(fetchImpl)
    const fbq = await browser.loadFbevents()
    fbq("consent", "revoke")
    fbq("init", "pixel_consent")
    fbq("track", "PageView")
    fbq("track", "Purchase", { value: 30, currency: "USD" }, { eventID: "c1" })
    await browser.flush()

    // Nothing sent while consent is revoked
    expect(runtime.instance().events()).toHaveLength(0)

    // Granting consent flushes held events in order and resumes sending
    fbq("consent", "grant")
    await browser.flush()
    expect(
      runtime
        .instance()
        .events()
        .map((e) => e.event_name),
    ).toEqual(["PageView", "Purchase"])
    expect(runtime.instance().events()[1]).toMatchObject({
      pixelId: "pixel_consent",
      event_id: "c1",
      custom_data: { value: 30, currency: "USD" },
    })

    // Subsequent events send normally
    fbq("track", "Lead")
    await browser.flush()
    expect(
      runtime
        .instance()
        .events()
        .map((e) => e.event_name),
    ).toEqual(["PageView", "Purchase", "Lead"])
  })
})
