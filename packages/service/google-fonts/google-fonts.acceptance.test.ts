import { describe, expect, test } from "bun:test"
import { createRuntime, DEFAULT_FONT_FAMILIES, GOOGLE_FONTS_PRESETS } from "./src/index.js"
import { createServer } from "./src/server.js"
import { FontConsumer } from "./test/consumer.js"

const ORIGIN = "http://fonts.emulator.test"

const makeConsumer = (
  runtime: ReturnType<typeof createRuntime>,
  headers: Record<string, string> = {},
) =>
  new FontConsumer({
    baseUrl: ORIGIN,
    headers,
    fetch: (input, init) =>
      runtime.fetch(input instanceof Request ? input : new Request(String(input), init)),
  })

describe("Google Fonts emulator — issue #1338 behaviors", () => {
  test("1. known family & weights emit one @font-face per weight and subset, and every src URL answers valid font/woff2", async () => {
    const runtime = createRuntime()
    const consumer = makeConsumer(runtime)

    const sheet = await consumer.loadCss2(["Inter:wght@400;700", "Roboto:wght@500"], {
      display: "swap",
    })
    expect(sheet.status).toBe(200)
    expect(sheet.contentType).toContain("text/css")
    // Inter (2 weights × 2 subsets) + Roboto (1 weight × 2 subsets) = 6 rules
    expect(sheet.rules.length).toBe(6)

    const interWeights = sheet.rules.filter((r) => r.family === "Inter").map((r) => r.weight)
    expect(interWeights).toEqual(["400", "400", "700", "700"])
    expect(sheet.rules.every((r) => r.display === "swap")).toBe(true)
    expect(sheet.rules.every((r) => r.srcUrl.startsWith(`${ORIGIN}/s/`))).toBe(true)

    for (const rule of sheet.rules) {
      const font = await consumer.fetchFontFile(rule.srcUrl)
      expect(font.status).toBe(200)
      expect(font.contentType).toBe("font/woff2")
      expect(font.isWoff2).toBe(true)
      expect(font.bytes.byteLength).toBeGreaterThanOrEqual(48)
    }
  })

  test("2. unknown family answers 400 by default, and serves a stand-in font when allowStandIns is enabled", async () => {
    const runtime = createRuntime()
    const consumer = makeConsumer(runtime)

    const missing = await consumer.loadCss2(["Definitely Not A Real Font:wght@400;700"])
    expect(missing.status).toBe(400)
    expect(missing.corsOrigin).toBe("*")

    // Toggle stand-in mode via admin API
    const updateRes = await runtime.fetch(
      new Request(`${ORIGIN}/__admin/settings`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ allowStandIns: true }),
      }),
    )
    expect(updateRes.status).toBe(200)
    expect(await updateRes.json()).toEqual({ allowStandIns: true, staticBaseUrl: null })

    const standIn = await consumer.loadCss2(["Definitely Not A Real Font:wght@400;700"], {
      display: "swap",
    })
    expect(standIn.status).toBe(200)
    expect(standIn.rules.length).toBe(4)
    expect(standIn.rules[0]?.family).toBe("Definitely Not A Real Font")

    for (const rule of standIn.rules) {
      const font = await consumer.fetchFontFile(rule.srcUrl)
      expect(font.status).toBe(200)
      expect(font.contentType).toBe("font/woff2")
      expect(font.isWoff2).toBe(true)
    }
  })

  test("3. CORS Access-Control-Allow-Origin: * is set on CSS2, CSS1, WOFF2, and error responses", async () => {
    const runtime = createRuntime()
    const consumer = makeConsumer(runtime)

    const css2 = await consumer.loadCss2(["Inter:wght@400"])
    expect(css2.corsOrigin).toBe("*")

    const css1 = await consumer.loadCss1("Roboto:400,700")
    expect(css1.status).toBe(200)
    expect(css1.corsOrigin).toBe("*")

    const font = await consumer.fetchFontFile(css2.rules[0]?.srcUrl ?? "")
    expect(font.corsOrigin).toBe("*")

    const badCss = await consumer.loadCss2(["NoSuchFont"])
    expect(badCss.status).toBe(400)
    expect(badCss.corsOrigin).toBe("*")

    const badFont = await consumer.fetchFontFile(`${ORIGIN}/s/unknown/v1/file.woff2`)
    expect(badFont.status).toBe(404)
    expect(badFont.corsOrigin).toBe("*")
  })

  test("4. weight ranges and ital,wght@ tuples are parsed; out-of-order tuples or unsorted axes give 400", async () => {
    const runtime = createRuntime()
    const consumer = makeConsumer(runtime)

    // Variable weight range
    const rangeSheet = await consumer.loadCss2(["Inter:wght@100..900"])
    expect(rangeSheet.status).toBe(200)
    expect(rangeSheet.rules.length).toBe(2)
    expect(rangeSheet.rules[0]?.weight).toBe("100 900")
    expect(rangeSheet.rules[0]?.style).toBe("normal")

    // Sorted ital,wght tuples
    const italSheet = await consumer.loadCss2(["Roboto:ital,wght@0,400;0,700;1,400;1,700"])
    expect(italSheet.status).toBe(200)
    // 4 tuples × 2 subsets = 8 rules
    expect(italSheet.rules.length).toBe(8)
    expect(italSheet.rules.filter((r) => r.style === "italic").length).toBe(4)

    // Out-of-order weights -> 400
    expect((await consumer.loadCss2(["Inter:wght@700;400"])).status).toBe(400)
    // Duplicate weights -> 400
    expect((await consumer.loadCss2(["Inter:wght@400;400"])).status).toBe(400)
    // Out-of-order ital,wght tuples -> 400
    expect((await consumer.loadCss2(["Roboto:ital,wght@1,400;0,400"])).status).toBe(400)
    expect((await consumer.loadCss2(["Roboto:ital,wght@0,700;0,400"])).status).toBe(400)
    // Unsorted axis tags (wght,ital instead of ital,wght) -> 400
    expect((await consumer.loadCss2(["Roboto:wght,ital@400,0"])).status).toBe(400)
    // Reversed range -> 400
    expect((await consumer.loadCss2(["Inter:wght@900..100"])).status).toBe(400)
  })

  test("legacy GET /css?family=… parses pipe-separated families and italic variants", async () => {
    const runtime = createRuntime()
    const consumer = makeConsumer(runtime)

    const sheet = await consumer.loadCss1("Roboto:400,700|Open Sans:400i,700italic", {
      display: "fallback",
    })
    expect(sheet.status).toBe(200)
    // 2 families × 2 variants × 2 subsets = 8 rules
    expect(sheet.rules.length).toBe(8)
    const openSans = sheet.rules.filter((r) => r.family === "Open Sans")
    expect(openSans.length).toBe(4)
    expect(openSans.every((r) => r.style === "italic")).toBe(true)
    expect(openSans.every((r) => r.display === "fallback")).toBe(true)

    const font = await consumer.fetchFontFile(openSans[0]?.srcUrl ?? "")
    expect(font.status).toBe(200)
    expect(font.isWoff2).toBe(true)
  })

  test("5. delay and failure presets let tests verify fallback fonts", async () => {
    const runtime = createRuntime()
    const consumer = makeConsumer(runtime)

    const sheet = await consumer.loadCss2(["Inter:wght@400"])
    const fontUrl = sheet.rules[0]?.srcUrl ?? ""

    // font_unavailable -> 503 on WOFF2
    runtime.applyPreset("font_unavailable", "default", { count: 1 })
    const failedFont = await consumer.fetchFontFile(fontUrl)
    expect(failedFont.status).toBe(503)
    expect(failedFont.corsOrigin).toBe("*")
    // Next fetch succeeds again
    expect((await consumer.fetchFontFile(fontUrl)).status).toBe(200)

    // stylesheet_unavailable -> 503 on /css2
    runtime.applyPreset("stylesheet_unavailable", "default", { count: 1 })
    expect((await consumer.loadCss2(["Inter:wght@400"])).status).toBe(503)
    await runtime.fetch(new Request(`${ORIGIN}/__admin/faults`, { method: "DELETE" }))

    // rate_limited -> 429 on /css2 and /s/...
    runtime.applyPreset("rate_limited", "default", { count: 1 })
    expect((await consumer.loadCss2(["Inter:wght@400"])).status).toBe(429)
    expect((await consumer.fetchFontFile(fontUrl)).status).toBe(429)
    await runtime.fetch(new Request(`${ORIGIN}/__admin/faults`, { method: "DELETE" }))

    // slow_fonts -> delayed response (override delay to 40ms so test stays fast)
    runtime.applyPreset("slow_fonts", "default", { delay: 40, count: 1 })
    const start = performance.now()
    const slowFont = await consumer.fetchFontFile(fontUrl)
    const elapsed = performance.now() - start
    expect(slowFont.status).toBe(200)
    expect(elapsed).toBeGreaterThanOrEqual(30)

    // font_timeout -> drops connection (rejects fetch)
    runtime.applyPreset("font_timeout", "default", { count: 1 })
    await expect(consumer.fetchFontFile(fontUrl)).rejects.toThrow()
  })
})

describe("Google Fonts contract, admin API, namespaces, and HTTP server", () => {
  test("admin health, presets catalog, custom families, and namespace isolation", async () => {
    const runtime = createRuntime()

    // Health check
    const health = await runtime.fetch(new Request(`${ORIGIN}/__admin/health`))
    expect(health.status).toBe(200)

    // Presets catalog includes all declared presets
    const presetsRes = await runtime.fetch(new Request(`${ORIGIN}/__admin/faults/presets`))
    expect(presetsRes.status).toBe(200)
    const presetsBody = (await presetsRes.json()) as { presets: Array<{ name: string }> }
    const presetNames = presetsBody.presets.map((p) => p.name)
    for (const key of Object.keys(GOOGLE_FONTS_PRESETS)) {
      expect(presetNames).toContain(key)
    }

    // Default catalog seeded
    const listRes = await runtime.fetch(new Request(`${ORIGIN}/__admin/families`))
    expect(listRes.status).toBe(200)
    const listed = (await listRes.json()) as { families: Array<{ name: string }> }
    expect(listed.families.length).toBe(DEFAULT_FONT_FAMILIES.length)

    // Add a custom family only in namespace "ns-a"
    const addRes = await runtime.fetch(
      new Request(`${ORIGIN}/__admin/families`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-emulates-namespace": "ns-a",
        },
        body: JSON.stringify({ name: "Brand Sans", weights: [400, 700] }),
      }),
    )
    expect(addRes.status).toBe(201)

    // Available in ns-a via header and via /__admin/ns/ns-a/
    const consumerA = makeConsumer(runtime, { "x-emulates-namespace": "ns-a" })
    expect((await consumerA.loadCss2(["Brand Sans:wght@400;700"])).status).toBe(200)

    const viaPathRes = await runtime.fetch(
      new Request(`${ORIGIN}/__admin/ns/ns-a/css2?family=Brand+Sans:wght@400`),
    )
    expect(viaPathRes.status).toBe(200)

    // Not visible in default namespace
    const consumerDefault = makeConsumer(runtime)
    expect((await consumerDefault.loadCss2(["Brand Sans:wght@400"])).status).toBe(400)

    // Delete custom family in ns-a
    const delRes = await runtime.fetch(
      new Request(`${ORIGIN}/__admin/families/brandsans`, {
        method: "DELETE",
        headers: { "x-emulates-namespace": "ns-a" },
      }),
    )
    expect(delRes.status).toBe(200)
    expect((await consumerA.loadCss2(["Brand Sans:wght@400"])).status).toBe(400)
  })

  test("served over HTTP with createServer()", async () => {
    const server = await createServer()
    try {
      const consumer = new FontConsumer({ baseUrl: server.url })
      const sheet = await consumer.loadCss2(["Inter:wght@400;700"], { display: "swap" })
      expect(sheet.status).toBe(200)
      expect(sheet.corsOrigin).toBe("*")
      expect(sheet.rules.length).toBe(4)
      const firstUrl = sheet.rules[0]?.srcUrl ?? ""
      expect(firstUrl.startsWith(server.url)).toBe(true)

      const font = await consumer.fetchFontFile(firstUrl)
      expect(font.status).toBe(200)
      expect(font.contentType).toBe("font/woff2")
      expect(font.isWoff2).toBe(true)
    } finally {
      await server.close()
    }
  })
})
