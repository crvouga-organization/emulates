import { expect, test } from "bun:test"
import { runInNewContext } from "node:vm"
import { createRuntime, type VercelRuntime } from "./src/index.js"

type BrowserHarnessOptions = {
  url: string
  referrer?: string
  scriptSrc: string
  dataset?: Record<string, string>
  vaq?: unknown[][]
  siq?: unknown[][]
  navigationResponseStart?: number
}

function createBrowserHarness(runtime: VercelRuntime, options: BrowserHarnessOptions) {
  const pending: Promise<Response>[] = []
  let currentUrl = new URL(options.url)
  const listeners = new Map<string, Array<() => void>>()

  const location = {
    get href() {
      return currentUrl.toString()
    },
    get origin() {
      return currentUrl.origin
    },
    get pathname() {
      return currentUrl.pathname
    },
    get search() {
      return currentUrl.search
    },
  }

  const history = {
    pushState(_state: unknown, _unused: string, nextUrl?: string | URL | null) {
      if (nextUrl) {
        currentUrl = new URL(String(nextUrl), currentUrl)
      }
    },
  }

  const windowObj: Record<string, unknown> = {
    URL,
    Date,
    location,
    history,
    fetch(input: string, init?: RequestInit) {
      const target = new URL(input, currentUrl).toString()
      const promise = runtime.fetch(new Request(target, init))
      pending.push(promise)
      return promise
    },
    addEventListener(type: string, fn: () => void) {
      const list = listeners.get(type) ?? []
      list.push(fn)
      listeners.set(type, list)
    },
  }
  if (options.vaq) windowObj.vaq = options.vaq
  if (options.siq) windowObj.siq = options.siq

  const documentObj = {
    referrer: options.referrer ?? "",
    currentScript: {
      src: options.scriptSrc,
      dataset: options.dataset ?? {},
    },
  }

  const performanceObj =
    options.navigationResponseStart !== undefined
      ? {
          getEntriesByType(type: string) {
            return type === "navigation" ? [{ responseStart: options.navigationResponseStart }] : []
          },
        }
      : undefined

  const sandbox: Record<string, unknown> = {
    window: windowObj,
    document: documentObj,
    URL,
    Date,
    ...(performanceObj ? { performance: performanceObj } : {}),
  }

  return {
    window: windowObj,
    history,
    navigate(nextUrl: string) {
      ;(windowObj.history as typeof history).pushState({}, "", nextUrl)
    },
    popstate(nextUrl: string) {
      currentUrl = new URL(nextUrl, currentUrl)
      for (const fn of listeners.get("popstate") ?? []) fn()
    },
    exec(script: string) {
      runInNewContext(script, sandbox)
    },
    async flush() {
      const responses = await Promise.all(pending.splice(0))
      for (const res of responses) {
        expect(res.status).toBe(200)
      }
    },
  }
}

test("serves Web Analytics and Speed Insights scripts without auth", async () => {
  const runtime = createRuntime()

  for (const path of ["/_vercel/insights/script.js", "/_vercel/speed-insights/script.js"]) {
    const res = await runtime.fetch(new Request(`http://app.test${path}`))
    expect(res.status).toBe(200)
    expect(res.headers.get("content-type")).toBe("application/javascript; charset=utf-8")
    const body = await res.text()
    expect(body.length).toBeGreaterThan(100)
  }
})

test("Web Analytics records initial pageview, SPA navigations, and custom track() events", async () => {
  const runtime = createRuntime()
  const scriptRes = await runtime.fetch(new Request("http://app.test/_vercel/insights/script.js"))
  const script = await scriptRes.text()

  const browser = createBrowserHarness(runtime, {
    url: "https://app.test/",
    referrer: "https://referrer.test/docs",
    scriptSrc: "https://app.test/_vercel/insights/script.js",
    dataset: { sdkn: "@vercel/analytics/next", sdkv: "1.5.0" },
    vaq: [["event", { name: "queued_click", data: { button: "hero" } }]],
  })

  browser.exec(script)
  browser.navigate("/pricing?plan=pro")
  browser.popstate("/")

  const va = browser.window.va as (cmd: string, payload?: unknown) => void
  va("event", { name: "signup", data: { tier: "team", seats: 5 } })
  await browser.flush()

  const adminRes = await runtime.fetch(new Request("http://app.test/__admin/analytics"))
  expect(adminRes.status).toBe(200)
  const { events } = (await adminRes.json()) as {
    events: Array<{
      id: string
      type: string
      url: string
      path: string
      referrer: string | null
      name: string | null
      data: Record<string, unknown> | null
      sdkName: string | null
      sdkVersion: string | null
    }>
  }

  expect(events).toHaveLength(5)
  expect(events[0]).toMatchObject({
    id: "va_1",
    type: "pageview",
    url: "https://app.test/",
    path: "/",
    referrer: "https://referrer.test/docs",
    name: null,
    sdkName: "@vercel/analytics/next",
    sdkVersion: "1.5.0",
  })
  expect(events[1]).toMatchObject({
    type: "event",
    name: "queued_click",
    data: { button: "hero" },
  })
  expect(events[2]).toMatchObject({
    type: "pageview",
    url: "https://app.test/pricing?plan=pro",
    path: "/pricing?plan=pro",
  })
  expect(events[3]).toMatchObject({
    type: "pageview",
    url: "https://app.test/",
    path: "/",
  })
  expect(events[4]).toMatchObject({
    type: "event",
    name: "signup",
    data: { tier: "team", seats: 5 },
  })

  // Filter admin reads by type, name, and path.
  const onlyEventsRes = await runtime.fetch(
    new Request("http://app.test/__admin/analytics?type=event&name=signup"),
  )
  const onlyEvents = (await onlyEventsRes.json()) as { events: Array<{ name: string }> }
  expect(onlyEvents.events).toHaveLength(1)
  expect(onlyEvents.events[0]?.name).toBe("signup")

  const pricingViewsRes = await runtime.fetch(
    new Request("http://app.test/__admin/analytics?type=pageview&path=%2Fpricing%3Fplan%3Dpro"),
  )
  const pricingViews = (await pricingViewsRes.json()) as { events: Array<{ path: string }> }
  expect(pricingViews.events).toHaveLength(1)
  expect(pricingViews.events[0]?.path).toBe("/pricing?plan=pro")
})

test("Web Analytics respects beforeSend returning null and beforeSend URL rewriting", async () => {
  const runtime = createRuntime()
  const script = await (
    await runtime.fetch(new Request("http://app.test/_vercel/insights/script.js"))
  ).text()

  // Case 1: beforeSend returns null -> nothing is sent (neither initial pageview nor track).
  const blocked = createBrowserHarness(runtime, {
    url: "https://app.test/private",
    scriptSrc: "https://app.test/_vercel/insights/script.js",
    vaq: [["beforeSend", () => null]],
  })
  blocked.exec(script)
  ;(blocked.window.va as (cmd: string, payload?: unknown) => void)("event", {
    name: "secret_action",
    data: { token: "xyz" },
  })
  await blocked.flush()
  expect(runtime.instance().analyticsEvents()).toHaveLength(0)

  // Case 2: beforeSend rewrites URL and filters only /private paths.
  const rewritten = createBrowserHarness(runtime, {
    url: "https://app.test/checkout?secret=123&step=2",
    scriptSrc: "https://app.test/_vercel/insights/script.js",
    vaq: [
      [
        "beforeSend",
        (event: { type: string; url: string }) => {
          if (event.url.includes("/private")) return null
          const parsed = new URL(event.url)
          parsed.searchParams.delete("secret")
          return { ...event, url: parsed.toString() }
        },
      ],
    ],
  })
  rewritten.exec(script)
  rewritten.navigate("/private/settings")
  ;(rewritten.window.va as (cmd: string, payload?: unknown) => void)("event", {
    name: "checkout_submit",
  })
  await rewritten.flush()

  const recorded = runtime.instance().analyticsEvents()
  expect(recorded).toHaveLength(1)
  expect(recorded[0]).toMatchObject({
    type: "pageview",
    url: "https://app.test/checkout?step=2",
    path: "/checkout?step=2",
  })
})

test("Web Analytics honours data-disable-auto-track and manual pageview with route", async () => {
  const runtime = createRuntime()
  const script = await (
    await runtime.fetch(new Request("http://app.test/_vercel/insights/script.js"))
  ).text()

  const browser = createBrowserHarness(runtime, {
    url: "https://app.test/posts/42",
    scriptSrc: "https://app.test/_vercel/insights/script.js",
    dataset: { disableAutoTrack: "1" },
  })
  browser.exec(script)
  browser.navigate("/posts/43")
  await browser.flush()
  expect(runtime.instance().analyticsEvents()).toHaveLength(0)

  const va = browser.window.va as (cmd: string, payload?: unknown) => void
  va("pageview", { route: "/posts/[id]", path: "/posts/43" })
  await browser.flush()

  const recorded = runtime.instance().analyticsEvents()
  expect(recorded).toHaveLength(1)
  expect(recorded[0]).toMatchObject({
    type: "pageview",
    url: "https://app.test/posts/43",
    path: "/posts/43",
    route: "/posts/[id]",
  })
})

test("Speed Insights script records vitals, respects route and beforeSend, and exposes admin readback", async () => {
  const runtime = createRuntime()
  const script = await (
    await runtime.fetch(new Request("http://app.test/_vercel/speed-insights/script.js"))
  ).text()

  const browser = createBrowserHarness(runtime, {
    url: "https://app.test/checkout?token=abc",
    scriptSrc: "https://app.test/_vercel/speed-insights/script.js",
    dataset: { dsn: "dsn_test_123", sdkn: "@vercel/speed-insights/next", sdkv: "1.2.0" },
    navigationResponseStart: 42.5,
    siq: [
      [
        "beforeSend",
        (event: { type: string; url: string; route?: string }) => {
          if (event.url.includes("/skip")) return null
          const parsed = new URL(event.url)
          parsed.searchParams.delete("token")
          return { ...event, url: parsed.toString() }
        },
      ],
      ["route", "/checkout"],
    ],
  })

  browser.exec(script)
  const si = browser.window.si as (cmd: string, payload?: unknown) => void
  si("vitals", { event_name: "LCP", value: 1234, speed: "4g" })
  si("vitals", { event_name: "CLS", value: 0.02, href: "https://app.test/skip" })
  await browser.flush()

  const adminRes = await runtime.fetch(new Request("http://app.test/__admin/speed-insights"))
  expect(adminRes.status).toBe(200)
  const { vitals } = (await adminRes.json()) as {
    vitals: Array<{
      dsn: string | null
      name: string | null
      value: number | null
      page: string | null
      href: string | null
      route: string | null
      speed: string | null
      sdkName: string | null
      sdkVersion: string | null
    }>
  }

  expect(vitals).toHaveLength(2)
  expect(vitals[0]).toMatchObject({
    dsn: "dsn_test_123",
    name: "TTFB",
    value: 42.5,
    page: "/checkout",
    href: "https://app.test/checkout",
    route: "/checkout",
    sdkName: "@vercel/speed-insights/next",
    sdkVersion: "1.2.0",
  })
  expect(vitals[1]).toMatchObject({
    dsn: "dsn_test_123",
    name: "LCP",
    value: 1234,
    page: "/checkout",
    href: "https://app.test/checkout",
    speed: "4g",
  })

  const filteredRes = await runtime.fetch(
    new Request("http://app.test/__admin/speed-insights?name=LCP&page=%2Fcheckout"),
  )
  const filtered = (await filteredRes.json()) as { vitals: Array<{ name: string }> }
  expect(filtered.vitals).toHaveLength(1)
  expect(filtered.vitals[0]?.name).toBe("LCP")
})

test("beacon ingest handles sendBeacon text/plain, stringified ed, batch vitals, validation, namespaces and reset", async () => {
  const runtime = createRuntime()

  // text/plain JSON body (as sent by navigator.sendBeacon) and stringified `ed`
  const viewRes = await runtime.fetch(
    new Request("http://app.test/_vercel/insights/view", {
      method: "POST",
      headers: { "content-type": "text/plain;charset=UTF-8" },
      body: JSON.stringify({ o: "https://app.test/landing", r: "https://search.test" }),
    }),
  )
  expect(viewRes.status).toBe(200)

  const eventRes = await runtime.fetch(
    new Request("http://app.test/_vercel/insights/event", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        o: "https://app.test/landing",
        en: "purchase",
        ed: JSON.stringify({ amount: 49 }),
      }),
    }),
  )
  expect(eventRes.status).toBe(200)

  // Batch vitals array
  const vitalsRes = await runtime.fetch(
    new Request("http://app.test/_vercel/speed-insights/vitals", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify([
        { event_name: "FCP", value: 320, page: "/landing" },
        { event_name: "INP", value: 64, page: "/landing" },
      ]),
    }),
  )
  expect(vitalsRes.status).toBe(200)

  // Malformed payloads return 400
  const badJson = await runtime.fetch(
    new Request("http://app.test/_vercel/insights/view", {
      method: "POST",
      body: "{not-json",
    }),
  )
  expect(badJson.status).toBe(400)

  const badType = await runtime.fetch(new Request("http://app.test/__admin/analytics?type=invalid"))
  expect(badType.status).toBe(400)

  // Verify decoded event data
  const events = runtime.instance().analyticsEvents()
  expect(events).toHaveLength(2)
  expect(events[1]?.data).toEqual({ amount: 49 })
  expect(runtime.instance().speedInsightsVitals()).toHaveLength(2)

  // Namespace isolation
  await runtime.fetch(
    new Request("http://app.test/_vercel/insights/view", {
      method: "POST",
      headers: { "x-emulates-namespace": "worker-2", "content-type": "application/json" },
      body: JSON.stringify({ o: "https://app.test/other" }),
    }),
  )
  expect(runtime.instance("default").analyticsEvents()).toHaveLength(2)
  expect(runtime.instance("worker-2").analyticsEvents()).toHaveLength(1)

  // Clear via DELETE admin routes
  const clearedAnalytics = await (
    await runtime.fetch(new Request("http://app.test/__admin/analytics", { method: "DELETE" }))
  ).json()
  expect(clearedAnalytics).toEqual({ cleared: 2 })
  expect(runtime.instance().analyticsEvents()).toHaveLength(0)

  const clearedVitals = await (
    await runtime.fetch(new Request("http://app.test/__admin/speed-insights", { method: "DELETE" }))
  ).json()
  expect(clearedVitals).toEqual({ cleared: 2 })
  expect(runtime.instance().speedInsightsVitals()).toHaveLength(0)

  // worker-2 namespace still intact until reset
  expect(runtime.instance("worker-2").analyticsEvents()).toHaveLength(1)
  await runtime.instance("worker-2").reset()
  expect(runtime.instance("worker-2").analyticsEvents()).toHaveLength(0)
})
