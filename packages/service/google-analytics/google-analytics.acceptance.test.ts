import { describe, expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"
import { createServer } from "./src/server.js"
import { createAnalyticsConsumer, createSimulatedBrowser } from "./test/consumer.js"

const BASE = "https://analytics.emulates.test"

describe("Google Analytics 4 & Google Ads acceptance (issue #1337)", () => {
  test("1. Given gtag('config', id), one page_view is recorded", async () => {
    const runtime = createRuntime()
    const consumer = createAnalyticsConsumer(BASE, (r) => runtime.fetch(new Request(r)))
    const browser = createSimulatedBrowser({
      emulatorUrl: BASE,
      pageUrl: "https://shop.example.test/products/widget",
      title: "Widget",
      fetch: (r) => runtime.fetch(new Request(r)),
    })

    // Commands pushed before /gtag/js finishes loading (standard snippet order)
    browser.window.gtag("js", new Date("2026-01-01T00:00:00Z"))
    browser.window.gtag("config", "G-SHOP123456")

    await browser.loadGtag("G-SHOP123456")
    await browser.flush()

    const events = await consumer.listEvents({ measurement_id: "G-SHOP123456" })
    expect(events).toHaveLength(1)
    expect(events[0]?.eventName).toBe("page_view")
    expect(events[0]?.measurementId).toBe("G-SHOP123456")
    expect(events[0]?.pageLocation).toBe("https://shop.example.test/products/widget")
    expect(events[0]?.pageTitle).toBe("Widget")
    expect(events[0]?.clientId).toBeDefined()
    expect(events[0]?.sessionId).toBeDefined()
    expect(events[0]?.source).toBe("g_collect")
  })

  test("2. Given a purchase event with items, value, currency and items can be read back decoded", async () => {
    const runtime = createRuntime()
    const consumer = createAnalyticsConsumer(BASE, (r) => runtime.fetch(new Request(r)))
    const browser = createSimulatedBrowser({
      emulatorUrl: BASE,
      pageUrl: "https://shop.example.test/checkout/complete",
      title: "Order Confirmed",
      fetch: (r) => runtime.fetch(new Request(r)),
    })

    await browser.loadGtag("G-SHOP123456")
    browser.window.gtag("config", "G-SHOP123456", { send_page_view: false })
    browser.window.gtag("event", "purchase", {
      transaction_id: "T_98765",
      value: 74.5,
      currency: "USD",
      tax: 4.5,
      items: [
        {
          item_id: "SKU_1",
          item_name: "Blue Widget",
          item_brand: "Acme",
          item_category: "Widgets",
          price: 25,
          quantity: 2,
        },
        {
          item_id: "SKU_2",
          item_name: "Red Sprocket",
          price: 20,
          quantity: 1,
        },
      ],
    })
    await browser.flush()

    const events = await consumer.listEvents({ event_name: "purchase" })
    expect(events).toHaveLength(1)
    const purchase = events[0]
    expect(purchase?.value).toBe(74.5)
    expect(purchase?.currency).toBe("USD")
    expect(purchase?.params.transaction_id).toBe("T_98765")
    expect(purchase?.params.tax).toBe(4.5)
    expect(purchase?.items).toEqual([
      {
        item_id: "SKU_1",
        item_name: "Blue Widget",
        item_brand: "Acme",
        item_category: "Widgets",
        price: 25,
        quantity: 2,
      },
      {
        item_id: "SKU_2",
        item_name: "Red Sprocket",
        price: 20,
        quantity: 1,
      },
    ])
  })

  test("3. Given send_page_view: false, no page_view is recorded", async () => {
    const runtime = createRuntime()
    const consumer = createAnalyticsConsumer(BASE, (r) => runtime.fetch(new Request(r)))
    const browser = createSimulatedBrowser({
      emulatorUrl: BASE,
      pageUrl: "https://shop.example.test/",
      fetch: (r) => runtime.fetch(new Request(r)),
    })

    await browser.loadGtag("G-NOPV123456")
    browser.window.gtag("config", "G-NOPV123456", { send_page_view: false })
    await browser.flush()

    const events = await consumer.listEvents()
    expect(events).toHaveLength(0)
  })

  test("4. Given _ga and _gl cookies or parameters, client id is preserved", async () => {
    const runtime = createRuntime()
    const consumer = createAnalyticsConsumer(BASE, (r) => runtime.fetch(new Request(r)))

    // 4a. Preserved from _ga cookie
    const browserFromCookie = createSimulatedBrowser({
      emulatorUrl: BASE,
      pageUrl: "https://shop.example.test/a",
      initialCookie: "_ga=GA1.1.123456789.1700000001",
      fetch: (r) => runtime.fetch(new Request(r)),
    })
    await browserFromCookie.loadGtag("G-CIDTEST01")
    browserFromCookie.window.gtag("config", "G-CIDTEST01")
    await browserFromCookie.flush()

    // 4b. Preserved from _gl cross-domain linker query parameter (base64url encoded)
    const encodedCid = btoa("987654321.1700000002").replace(/=+$/, ".")
    const browserFromGl = createSimulatedBrowser({
      emulatorUrl: BASE,
      pageUrl: `https://checkout.example.test/b?_gl=1*abc123*_ga*${encodedCid}`,
      fetch: (r) => runtime.fetch(new Request(r)),
    })
    await browserFromGl.loadGtag("G-CIDTEST01")
    browserFromGl.window.gtag("config", "G-CIDTEST01")
    await browserFromGl.flush()

    const events = await consumer.listEvents({ measurement_id: "G-CIDTEST01" })
    expect(events).toHaveLength(2)
    expect(events[0]?.clientId).toBe("123456789.1700000001")
    expect(events[1]?.clientId).toBe("987654321.1700000002")
  })

  test("5. Given denied consent, hit carries denied state and no cookie is written", async () => {
    const runtime = createRuntime()
    const consumer = createAnalyticsConsumer(BASE, (r) => runtime.fetch(new Request(r)))
    const browser = createSimulatedBrowser({
      emulatorUrl: BASE,
      pageUrl: "https://shop.example.test/?gclid=EAIaIQobChMI_CONSENT",
      fetch: (r) => runtime.fetch(new Request(r)),
    })

    browser.window.gtag("consent", "default", {
      ad_storage: "denied",
      analytics_storage: "denied",
      ad_user_data: "denied",
      ad_personalization: "denied",
    })
    browser.window.gtag("config", "G-CONSENT01")

    await browser.loadGtag("G-CONSENT01")
    await browser.flush()

    expect(browser.cookieWrites).toHaveLength(0)
    expect(browser.getCookie()).toBe("")

    const events = await consumer.listEvents({ measurement_id: "G-CONSENT01" })
    expect(events).toHaveLength(1)
    expect(events[0]?.consent?.ad_storage).toBe("denied")
    expect(events[0]?.consent?.analytics_storage).toBe("denied")
    expect(events[0]?.consent?.ad_user_data).toBe("denied")
    expect(events[0]?.consent?.ad_personalization).toBe("denied")
    expect(events[0]?.consent?.raw_gcs).toBe("G100")
  })

  test("6. Given gclid in the URL, Google Ads conversion and GA4 hit carry it", async () => {
    const runtime = createRuntime()
    const consumer = createAnalyticsConsumer(BASE, (r) => runtime.fetch(new Request(r)))
    const browser = createSimulatedBrowser({
      emulatorUrl: BASE,
      pageUrl: "https://shop.example.test/landing?gclid=EAIaIQobChMI_TEST_GCLID",
      fetch: (r) => runtime.fetch(new Request(r)),
    })

    await browser.loadGtag("G-ADS000001")
    browser.window.gtag("config", "G-ADS000001")
    browser.window.gtag("config", "AW-987654321")
    browser.window.gtag("event", "conversion", {
      send_to: "AW-987654321/AbCdEfGhIjKl",
      value: 120,
      currency: "EUR",
      transaction_id: "ORD_42",
    })
    await browser.flush()

    const events = await consumer.listEvents({ measurement_id: "G-ADS000001" })
    expect(events).toHaveLength(1)
    expect(events[0]?.gclid).toBe("EAIaIQobChMI_TEST_GCLID")

    const conversions = await consumer.listConversions({ gclid: "EAIaIQobChMI_TEST_GCLID" })
    expect(conversions).toHaveLength(1)
    expect(conversions[0]?.conversionId).toBe("987654321")
    expect(conversions[0]?.label).toBe("AbCdEfGhIjKl")
    expect(conversions[0]?.value).toBe(120)
    expect(conversions[0]?.currency).toBe("EUR")
    expect(conversions[0]?.transactionId).toBe("ORD_42")
    expect(conversions[0]?.gclid).toBe("EAIaIQobChMI_TEST_GCLID")
  })

  test("7. Debug Measurement Protocol endpoint reports invalid events and accepts valid ones", async () => {
    const runtime = createRuntime()
    const consumer = createAnalyticsConsumer(BASE, (r) => runtime.fetch(new Request(r)))

    const valid = await consumer.debugMeasurementProtocol("G-MP123456", "secret_1", {
      client_id: "123456.789012",
      events: [
        {
          name: "purchase",
          params: {
            currency: "USD",
            value: 19.99,
            items: [{ item_id: "SKU_1", item_name: "Hat", price: 19.99, quantity: 1 }],
          },
        },
      ],
    })
    expect(valid.status).toBe(200)
    expect(valid.validationMessages).toEqual([])
    // Debug endpoint does not store events
    expect(await consumer.listEvents()).toHaveLength(0)

    const invalid = await consumer.debugMeasurementProtocol("G-MP123456", "secret_1", {
      events: [
        { name: "first_visit" },
        { name: "123-bad-name", params: { "bad param": 1 } },
        { name: "purchase", params: { value: 50 } },
      ],
    })
    expect(invalid.status).toBe(200)
    const codes = invalid.validationMessages.map((m) => `${m.fieldPath}:${m.validationCode}`)
    expect(codes).toContain("client_id:MISSING_REQUIRED_PARAM")
    expect(codes).toContain("events[0].name:NAME_RESERVED")
    expect(codes).toContain("events[1].name:NAME_INVALID")
    expect(codes).toContain("events[1].params.bad param:NAME_INVALID")
    expect(codes).toContain("events[2].params.currency:MISSING_REQUIRED_PARAM")
  })

  test("Measurement Protocol /mp/collect and batched /g/collect decode and store events", async () => {
    const runtime = createRuntime()
    const consumer = createAnalyticsConsumer(BASE, (r) => runtime.fetch(new Request(r)))

    // Batched newline-delimited /g/collect
    const batchRes = await runtime.fetch(
      new Request(`${BASE}/g/collect?v=2&tid=G-BATCH01&cid=111.222&sid=333`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: [
          "en=page_view&dl=https%3A%2F%2Fexample.test%2F1",
          "en=add_to_cart&cu=USD&epn.value=15&pr1=idSKU_A~nmMug~pr15~qt1",
        ].join("\n"),
      }),
    )
    expect(batchRes.status).toBe(204)

    // Measurement Protocol /mp/collect
    const mpRes = await consumer.sendMeasurementProtocol("G-BATCH01", "secret_1", {
      client_id: "444.555",
      user_id: "user_9",
      consent: { ad_user_data: "GRANTED", ad_personalization: "DENIED" },
      events: [
        {
          name: "purchase",
          params: {
            currency: "USD",
            value: 30,
            session_id: "999",
            items: [{ item_id: "SKU_A", item_name: "Mug", price: 15, quantity: 2 }],
          },
        },
      ],
    })
    expect(mpRes.status).toBe(204)

    const allEvents = await consumer.listEvents({ measurement_id: "G-BATCH01" })
    expect(allEvents).toHaveLength(3)
    expect(allEvents[0]?.eventName).toBe("page_view")
    expect(allEvents[1]?.eventName).toBe("add_to_cart")
    expect(allEvents[1]?.items?.[0]?.item_id).toBe("SKU_A")
    expect(allEvents[2]?.source).toBe("mp_collect")
    expect(allEvents[2]?.userId).toBe("user_9")
    expect(allEvents[2]?.consent?.ad_personalization).toBe("denied")

    // Admin DELETE clears recorded events
    expect(await consumer.clearEvents()).toBe(3)
    expect(await consumer.listEvents()).toHaveLength(0)
  })

  test("Served over HTTP: gtag.js, conversion pixel GIF, CORS headers, and admin clear", async () => {
    const server = await createServer()
    try {
      const consumer = createAnalyticsConsumer(server.url, (r) => fetch(r))

      // CORS preflight on /g/collect
      const preflight = await fetch(`${server.url}/g/collect`, {
        method: "OPTIONS",
        headers: {
          origin: "https://app.example.test",
          "access-control-request-method": "POST",
          "access-control-request-headers": "content-type",
        },
      })
      expect(preflight.status).toBe(204)
      expect(preflight.headers.get("access-control-allow-origin")).toBe("https://app.example.test")
      expect(preflight.headers.get("access-control-allow-credentials")).toBe("true")

      // Conversion pixel returns 1x1 GIF with CORS headers
      const convRes = await fetch(
        `${server.url}/pagead/conversion/5551234/?label=signup&value=10&currency_code=USD&gclid=CLK_1`,
        { headers: { origin: "https://app.example.test" } },
      )
      expect(convRes.status).toBe(200)
      expect(convRes.headers.get("content-type")).toBe("image/gif")
      expect(convRes.headers.get("access-control-allow-origin")).toBe("https://app.example.test")
      const bytes = new Uint8Array(await convRes.arrayBuffer())
      // GIF89a header
      expect(bytes.slice(0, 6)).toEqual(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))

      const conversions = await consumer.listConversions({ conversion_id: "5551234" })
      expect(conversions).toHaveLength(1)
      expect(conversions[0]?.kind).toBe("conversion")
      expect(conversions[0]?.label).toBe("signup")
      expect(conversions[0]?.value).toBe(10)

      expect(await consumer.clearConversions()).toBe(1)
      expect(await consumer.listConversions()).toHaveLength(0)
    } finally {
      await server.close()
    }
  })
})
