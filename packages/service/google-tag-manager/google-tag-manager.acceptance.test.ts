import { describe, expect, test } from "bun:test"
import { createRuntime, DEFAULT_CONTAINER_ID, GOOGLE_TAG_MANAGER_PRESETS } from "./src/index.js"
import { createServer } from "./src/server.js"
import { createSimulatedBrowser, GtmConsumer } from "./test/consumer.js"

const BASE_URL = "https://www.googletagmanager.com"

const runtimeFetcher =
  (runtime: ReturnType<typeof createRuntime>) =>
  (input: string | URL | Request, init?: RequestInit) =>
    runtime.fetch(input instanceof Request ? input : new Request(input, init))

describe("Google Tag Manager acceptance (#1336)", () => {
  test("behavior 1: known container pushes gtm.js, gtm.dom, gtm.load and sets window.google_tag_manager[id]", async () => {
    const runtime = createRuntime({ clock: { now: () => 1_700_000_000_000 } })
    const fetcher = runtimeFetcher(runtime)
    const consumer = new GtmConsumer(BASE_URL, fetcher)
    const browser = createSimulatedBrowser(fetcher)

    const { status } = await consumer.loadContainerInBrowser(browser, DEFAULT_CONTAINER_ID)
    expect(status).toBe(200)
    expect(browser.window.google_tag_manager).toBeDefined()
    expect(browser.window.google_tag_manager?.[DEFAULT_CONTAINER_ID]?.loaded).toBe(true)

    await browser.window.google_tag_manager?.[DEFAULT_CONTAINER_ID]?.flush()

    const dl = browser.window.dataLayer as Array<{ event?: string }>
    const events = dl.map((item) => item.event)
    expect(events).toEqual(["gtm.js", "gtm.dom", "gtm.load"])

    const recorded = await consumer.readPushes({ containerId: DEFAULT_CONTAINER_ID })
    expect(recorded.map((p) => p.event)).toEqual(["gtm.js", "gtm.dom", "gtm.load"])

    // Default container has a page_view GA4 tag that should have fired on gtm.js.
    const fires = await consumer.readTagFires({ containerId: DEFAULT_CONTAINER_ID })
    expect(fires).toHaveLength(1)
    expect(fires[0]?.tagId).toBe("tag_ga4_page_view")
    expect(fires[0]?.event).toBe("gtm.js")
  })

  test("behavior 1 (loading document): gtm.dom and gtm.load wait for DOMContentLoaded and load", async () => {
    const runtime = createRuntime()
    const fetcher = runtimeFetcher(runtime)
    const consumer = new GtmConsumer(BASE_URL, fetcher)
    const browser = createSimulatedBrowser(fetcher, { readyState: "loading" })

    await consumer.loadContainerInBrowser(browser, DEFAULT_CONTAINER_ID)
    const dl = browser.window.dataLayer as Array<{ event?: string }>
    expect(dl.map((i) => i.event)).toEqual(["gtm.js"])

    browser.document.readyState = "interactive"
    browser.document.dispatchEvent("DOMContentLoaded")
    expect(dl.map((i) => i.event)).toEqual(["gtm.js", "gtm.dom"])

    browser.document.readyState = "complete"
    browser.window.dispatchEvent("load")
    expect(dl.map((i) => i.event)).toEqual(["gtm.js", "gtm.dom", "gtm.load"])
  })

  test("behavior 2: items pushed before the script loads are processed in order", async () => {
    const runtime = createRuntime()
    const fetcher = runtimeFetcher(runtime)
    const consumer = new GtmConsumer(BASE_URL, fetcher)
    await consumer.upsertContainer({
      id: "GTM-PRELOAD",
      triggers: [
        { id: "trg_a", type: "custom_event", eventName: "step_1" },
        { id: "trg_b", type: "custom_event", eventName: "step_2" },
      ],
      tags: [
        {
          id: "tag_a",
          name: "Step 1 HTML",
          type: "custom_html",
          triggerIds: ["trg_a"],
          html: "<script>window.__order.push('tag_1');</script>",
        },
        {
          id: "tag_b",
          name: "Step 2 HTML",
          type: "custom_html",
          triggerIds: ["trg_b"],
          html: "<script>window.__order.push('tag_2');</script>",
        },
      ],
    })

    const browser = createSimulatedBrowser(fetcher)
    browser.window.__order = []
    browser.window.dataLayer = [
      { pageType: "checkout" },
      { event: "step_1", seq: 1 },
      { event: "step_2", seq: 2 },
    ]

    await consumer.loadContainerInBrowser(browser, "GTM-PRELOAD")
    await browser.window.google_tag_manager?.["GTM-PRELOAD"]?.flush()

    expect(browser.window.__order).toEqual(["tag_1", "tag_2"])
    expect(browser.window.google_tag_manager?.["GTM-PRELOAD"]?.dataLayer.get("pageType")).toBe(
      "checkout",
    )

    const pushes = await consumer.readPushes({ containerId: "GTM-PRELOAD" })
    expect(pushes.map((p) => p.event)).toEqual([
      null,
      "step_1",
      "step_2",
      "gtm.js",
      "gtm.dom",
      "gtm.load",
    ])
  })

  test("behavior 3: tag on custom event x runs once when the page pushes x", async () => {
    const runtime = createRuntime()
    const fetcher = runtimeFetcher(runtime)
    const consumer = new GtmConsumer(BASE_URL, fetcher)
    await consumer.upsertContainer({
      id: "GTM-CUSTOM",
      triggers: [
        { id: "trg_x_1", type: "custom_event", eventName: "x" },
        { id: "trg_x_2", type: "custom_event", eventName: "x" },
      ],
      tags: [
        {
          id: "tag_x",
          name: "Custom X Tag",
          type: "custom_html",
          triggerIds: ["trg_x_1", "trg_x_2"],
          html: '<script>window.__xCount = (window.__xCount || 0) + 1;</script><span class="pixel">ok</span>',
        },
        {
          id: "tag_ga4_x",
          name: "GA4 X Event",
          type: "ga4_event",
          triggerIds: ["trg_x_1"],
          measurementId: "G-TEST1234",
          eventName: "custom_x_fired",
          parameters: { category: "engagement" },
        },
      ],
    })

    const browser = createSimulatedBrowser(fetcher)
    await consumer.loadContainerInBrowser(browser, "GTM-CUSTOM")

    const dl = browser.window.dataLayer as unknown[]
    dl.push({ event: "other_event" })
    expect(browser.window.__xCount).toBeUndefined()

    dl.push({ event: "x", detail: "clicked" })
    await browser.window.google_tag_manager?.["GTM-CUSTOM"]?.flush()

    expect(browser.window.__xCount).toBe(1)
    expect(browser.document.body.children).toHaveLength(1)
    expect(browser.document.body.children[0]?.attributes["data-gtm-tag"]).toBe("tag_x")

    const fires = await consumer.readTagFires({ containerId: "GTM-CUSTOM" })
    expect(fires).toHaveLength(2)
    expect(fires.find((f) => f.tagId === "tag_x")?.tagType).toBe("custom_html")
    expect(fires.find((f) => f.tagId === "tag_ga4_x")?.payload).toEqual({
      measurementId: "G-TEST1234",
      eventName: "custom_x_fired",
      parameters: { category: "engagement" },
    })
  })

  test("behavior 4: unknown container id answers 404 on /gtm.js and /ns.html", async () => {
    const runtime = createRuntime()
    const consumer = new GtmConsumer(BASE_URL, runtimeFetcher(runtime))

    const jsRes = await consumer.fetchContainerScript("GTM-DOESNOTEXIST")
    expect(jsRes.status).toBe(404)

    const nsRes = await consumer.fetchNoScriptFrame("GTM-DOESNOTEXIST")
    expect(nsRes.status).toBe(404)

    const validNs = await consumer.fetchNoScriptFrame(DEFAULT_CONTAINER_ID)
    expect(validNs.status).toBe(200)
    expect(validNs.headers.get("content-type")).toContain("text/html")
    expect(await validNs.text()).toContain(`data-gtm-container="${DEFAULT_CONTAINER_ID}"`)
  })

  test("behavior 5: eventCallback is invoked after tags finish", async () => {
    const runtime = createRuntime()
    const fetcher = runtimeFetcher(runtime)
    const consumer = new GtmConsumer(BASE_URL, fetcher)
    await consumer.upsertContainer({
      id: "GTM-CB",
      triggers: [{ id: "trg_checkout", type: "custom_event", eventName: "begin_checkout" }],
      tags: [
        {
          id: "tag_1",
          name: "First Tag",
          type: "custom_html",
          triggerIds: ["trg_checkout"],
          html: "<script>window.__trace.push('tag_1');</script>",
        },
        {
          id: "tag_2",
          name: "Second Tag",
          type: "custom_html",
          triggerIds: ["trg_checkout"],
          html: "<script>window.__trace.push('tag_2');</script>",
        },
      ],
    })

    const browser = createSimulatedBrowser(fetcher)
    const trace: string[] = []
    browser.window.__trace = trace
    await consumer.loadContainerInBrowser(browser, "GTM-CB")

    const dl = browser.window.dataLayer as unknown[]
    let callbackContainerId: string | undefined
    dl.push({
      event: "begin_checkout",
      eventCallback: (containerId: string) => {
        callbackContainerId = containerId
        trace.push("callback")
      },
    })
    await browser.window.google_tag_manager?.["GTM-CB"]?.flush()

    expect(trace).toEqual(["tag_1", "tag_2", "callback"])
    expect(callbackContainerId).toBe("GTM-CB")

    const pushes = await consumer.readPushes({ containerId: "GTM-CB", event: "begin_checkout" })
    expect(pushes).toHaveLength(1)
    expect(pushes[0]?.hadCallback).toBe(true)
    expect(pushes[0]?.firedTags).toEqual(["tag_1", "tag_2"])
  })

  test("behavior 6: Consent Mode defaults and updates are recorded (both array and gtag arguments)", async () => {
    const runtime = createRuntime()
    const fetcher = runtimeFetcher(runtime)
    const consumer = new GtmConsumer(BASE_URL, fetcher)
    const browser = createSimulatedBrowser(fetcher)

    // Pre-load consent default via gtag() pushing `arguments`
    const dl: unknown[] = []
    browser.window.dataLayer = dl
    function gtag(..._args: unknown[]) {
      // biome-ignore lint/complexity/noArguments: testing real gtag() snippet behavior
      dl.push(arguments)
    }
    gtag("consent", "default", {
      ad_storage: "denied",
      analytics_storage: "denied",
      wait_for_update: 500,
    })

    await consumer.loadContainerInBrowser(browser, DEFAULT_CONTAINER_ID)

    // Post-load consent update via array push
    dl.push([
      "consent",
      "update",
      {
        analytics_storage: "granted",
        ad_user_data: "granted",
      },
    ])
    await browser.window.google_tag_manager?.[DEFAULT_CONTAINER_ID]?.flush()

    expect(browser.window.google_tag_manager?.[DEFAULT_CONTAINER_ID]?.consent.current).toEqual({
      ad_storage: "denied",
      analytics_storage: "granted",
      ad_user_data: "granted",
      wait_for_update: 500,
    })

    const consent = await consumer.readConsent(DEFAULT_CONTAINER_ID)
    expect(consent.entries).toHaveLength(2)
    expect(consent.entries[0]?.command).toBe("default")
    expect(consent.entries[1]?.command).toBe("update")
    expect(consent.current).toEqual({
      ad_storage: "denied",
      analytics_storage: "granted",
      ad_user_data: "granted",
      wait_for_update: 500,
    })
  })

  test("behavior 7 & custom dataLayer name + history_change trigger: test can read every push", async () => {
    const runtime = createRuntime()
    const fetcher = runtimeFetcher(runtime)
    const consumer = new GtmConsumer(BASE_URL, fetcher)
    const browser = createSimulatedBrowser(fetcher)

    await consumer.loadContainerInBrowser(browser, DEFAULT_CONTAINER_ID, {
      dataLayerName: "myCustomLayer",
    })
    const customDl = browser.window.myCustomLayer as unknown[]
    expect(Array.isArray(customDl)).toBe(true)

    customDl.push({ event: "signup", plan: "pro" })
    browser.window.dispatchEvent("popstate")
    await browser.window.google_tag_manager?.[DEFAULT_CONTAINER_ID]?.flush()

    const pushes = await consumer.readPushes({ containerId: DEFAULT_CONTAINER_ID })
    expect(pushes.every((p) => p.dataLayerName === "myCustomLayer")).toBe(true)
    expect(pushes.map((p) => p.event)).toEqual([
      "gtm.js",
      "gtm.dom",
      "gtm.load",
      "signup",
      "gtm.historyChange",
    ])
    expect(pushes.find((p) => p.event === "signup")?.payload).toEqual({
      event: "signup",
      plan: "pro",
    })
  })
})

describe("Google Tag Manager contract, runtime, and HTTP server", () => {
  test("health, namespace isolation (header and path prefix), presets, and journal safety", async () => {
    const runtime = createRuntime()

    const health = await runtime.fetch(new Request(`${BASE_URL}/__admin/health`))
    expect(health.status).toBe(200)

    // Namespace isolation via header
    await runtime.fetch(
      new Request(`${BASE_URL}/__admin/containers`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-emulates-namespace": "ns-a" },
        body: JSON.stringify({ id: "GTM-ONLY-A" }),
      }),
    )
    const inA = await runtime.fetch(
      new Request(`${BASE_URL}/gtm.js?id=GTM-ONLY-A`, {
        headers: { "x-emulates-namespace": "ns-a" },
      }),
    )
    expect(inA.status).toBe(200)
    const inB = await runtime.fetch(
      new Request(`${BASE_URL}/gtm.js?id=GTM-ONLY-A`, {
        headers: { "x-emulates-namespace": "ns-b" },
      }),
    )
    expect(inB.status).toBe(404)

    // Namespace isolation via /__admin/ns/<name>/ prefix
    const viaPrefix = await runtime.fetch(
      new Request(`${BASE_URL}/__admin/ns/ns-a/gtm.js?id=GTM-ONLY-A`),
    )
    expect(viaPrefix.status).toBe(200)

    // Presets
    expect(Object.keys(GOOGLE_TAG_MANAGER_PRESETS)).toContain("container_unavailable")
    runtime.applyPreset("container_unavailable", "ns-b")
    const unavailable = await runtime.fetch(
      new Request(`${BASE_URL}/gtm.js?id=${DEFAULT_CONTAINER_ID}`, {
        headers: { "x-emulates-namespace": "ns-b" },
      }),
    )
    expect(unavailable.status).toBe(503)

    // Journal holds no request bodies
    const journalRes = await runtime.fetch(new Request(`${BASE_URL}/__admin/requests?all=1`))
    expect(journalRes.status).toBe(200)
    const journal = (await journalRes.json()) as { requests: Array<Record<string, unknown>> }
    expect(journal.requests.length).toBeGreaterThan(0)
    for (const entry of journal.requests) {
      expect(entry.body).toBeUndefined()
    }
  })

  test("pushes, consent and tag fires keep page order when the first request is the slowest", async () => {
    const runtime = createRuntime()
    const fetcher = runtimeFetcher(runtime)
    const consumer = new GtmConsumer(BASE_URL, fetcher)
    // Each request reaches the server sooner than the one sent before it.
    let delay = 60
    const browser = createSimulatedBrowser(async (input, init) => {
      delay = Math.max(0, delay - 10)
      await Bun.sleep(delay)
      return fetcher(input, init)
    })

    await consumer.loadContainerInBrowser(browser, DEFAULT_CONTAINER_ID)
    const dl = browser.window.dataLayer as unknown[]
    dl.push(["consent", "default", { ad_storage: "denied" }])
    dl.push(["consent", "update", { ad_storage: "granted" }])
    dl.push({ event: "purchase" })
    await browser.window.google_tag_manager?.[DEFAULT_CONTAINER_ID]?.flush()

    const pushes = await consumer.readPushes({ containerId: DEFAULT_CONTAINER_ID })
    expect(pushes.map((p) => p.sequence)).toEqual([1, 2, 3, 4, 5, 6])
    expect(pushes.map((p) => p.event)).toEqual([
      "gtm.js",
      "gtm.dom",
      "gtm.load",
      null,
      null,
      "purchase",
    ])
    const consent = await consumer.readConsent(DEFAULT_CONTAINER_ID)
    expect(consent.entries.map((entry) => entry.command)).toEqual(["default", "update"])
  })

  test("a page that leaves sends every waiting push at once, so none is lost", async () => {
    const runtime = createRuntime()
    const fetcher = runtimeFetcher(runtime)
    const consumer = new GtmConsumer(BASE_URL, fetcher)
    const sent: Array<string | null> = []
    // No request ever completes, as when the page unloads before any answer arrives.
    const browser = createSimulatedBrowser((_input, init) => {
      sent.push((JSON.parse(String(init?.body)) as { event: string | null }).event)
      return new Promise<Response>(() => {})
    })

    await consumer.loadContainerInBrowser(browser, DEFAULT_CONTAINER_ID)
    const dl = browser.window.dataLayer as unknown[]
    dl.push({ event: "cta_click" })
    expect(sent).toEqual(["gtm.js"])

    browser.window.dispatchEvent("pagehide")
    dl.push({ event: "pushed_while_leaving" })
    expect(sent).toEqual(["gtm.js", "gtm.dom", "gtm.load", "cta_click", "pushed_while_leaving"])
  })

  test("a failed request does not stop the pushes after it", async () => {
    const runtime = createRuntime()
    const fetcher = runtimeFetcher(runtime)
    const consumer = new GtmConsumer(BASE_URL, fetcher)
    let calls = 0
    const browser = createSimulatedBrowser((input, init) => {
      calls += 1
      if (calls === 1) throw new Error("blocked before sending")
      if (calls === 2) return Promise.reject(new Error("offline"))
      return fetcher(input, init)
    })

    await consumer.loadContainerInBrowser(browser, DEFAULT_CONTAINER_ID)
    await browser.window.google_tag_manager?.[DEFAULT_CONTAINER_ID]?.flush()

    const pushes = await consumer.readPushes({ containerId: DEFAULT_CONTAINER_ID })
    expect(pushes.map((p) => p.event)).toEqual(["gtm.load"])
  })

  test("served over HTTP via createServer() and plain fetch", async () => {
    const server = await createServer()
    try {
      const consumer = new GtmConsumer(server.url)
      const browser = createSimulatedBrowser((input, init) => fetch(input, init))

      const { status } = await consumer.loadContainerInBrowser(browser, DEFAULT_CONTAINER_ID)
      expect(status).toBe(200)

      const dl = browser.window.dataLayer as unknown[]
      dl.push({ event: "purchase", value: 49.99, currency: "USD" })
      await browser.window.google_tag_manager?.[DEFAULT_CONTAINER_ID]?.flush()

      const pushes = await consumer.readPushes({ containerId: DEFAULT_CONTAINER_ID })
      expect(pushes.map((p) => p.event)).toEqual(["gtm.js", "gtm.dom", "gtm.load", "purchase"])
    } finally {
      await server.close()
    }
  })
})
