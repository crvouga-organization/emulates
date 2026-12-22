import { describe, expect, test } from "bun:test"
import { createRuntime, EMBEDS_PRESETS, parseBootSettings } from "./src/index.js"
import { createServer, DEFAULT_PORT, serveTarget } from "./src/server.js"
import { EmbedPageConsumer } from "./test/consumer.js"

const fixedNow = () => Date.parse("2026-01-15T12:00:00.000Z")

describe("Generic Embeds acceptance (#1339)", () => {
  test("Behavior 1: iframe embed posts configured postMessage and script embed injects + resizes iframe", async () => {
    const runtime = createRuntime({
      clock: { now: fixedNow },
      embeds: [
        {
          path: "/widgets/reviews.html",
          kind: "iframe",
          width: 400,
          height: 360,
          text: "Customer Reviews",
          message: { type: "RESIZE_HEIGHT", height: 360, widget: "reviews" },
        },
        {
          path: "/widgets/reviews.js",
          kind: "script",
          width: 400,
          height: 120,
          text: "Customer Reviews",
          iframeSrc: "/widgets/reviews.html",
          targetSelector: "#reviews-slot",
          messageType: "RESIZE_HEIGHT",
          heightKey: "height",
        },
      ],
    })
    const consumer = new EmbedPageConsumer("https://embeds.test", (req) => runtime.fetch(req))

    // Direct iframe load posts the configured message
    const iframeDirect = await consumer.loadIframe("/widgets/reviews.html")
    expect(iframeDirect.status).toBe(200)
    expect(iframeDirect.contentType).toContain("text/html")
    expect(iframeDirect.html).toContain("Customer Reviews")
    expect(iframeDirect.postedMessages).toEqual([
      { data: { type: "RESIZE_HEIGHT", height: 360, widget: "reviews" }, targetOrigin: "*" },
    ])

    // Loader script injects iframe into target selector and resizes it from 120px to 360px
    const widget = await consumer.loadScriptWidget("/widgets/reviews.js", {
      hasTargetSelector: "#reviews-slot",
    })
    expect(widget.scriptStatus).toBe(200)
    expect(widget.iframeStatus).toBe(200)
    expect(widget.insertedInto).toBe("target")
    expect(widget.iframe?.src).toBe("https://embeds.test/widgets/reviews.html")
    expect(widget.iframe?.height).toBe("360")
    expect(widget.iframe?.style.height).toBe("360px")
    expect(widget.iframe?.width).toBe("400")
  })

  test("Behavior 1b: default seeded script injects next to document.currentScript when no targetSelector is set", async () => {
    const runtime = createRuntime({ clock: { now: fixedNow } })
    const consumer = new EmbedPageConsumer("https://embeds.test", (req) => runtime.fetch(req))

    const widget = await consumer.loadScriptWidget("/embed/widget.js")
    expect(widget.scriptStatus).toBe(200)
    expect(widget.iframeStatus).toBe(200)
    expect(widget.insertedInto).toBe("afterScript")
    expect(widget.iframe?.height).toBe("240")
    expect(widget.postedMessages).toEqual([
      { data: { type: "RESIZE_HEIGHT", height: 240 }, targetOrigin: "*" },
    ])
  })

  test("Behavior 2: image embeds (SVG and PNG) have exact configured dimensions and visible content", async () => {
    const runtime = createRuntime({
      clock: { now: fixedNow },
      embeds: [
        {
          path: "/badges/trust.svg",
          kind: "image",
          format: "svg",
          width: 220,
          height: 64,
          text: "Trusted Merchant",
        },
        {
          path: "/badges/seal.png",
          kind: "image",
          format: "png",
          width: 128,
          height: 52,
          text: "Verified Seal",
          backgroundColor: "#eef2ff",
          borderColor: "#4f46e5",
          textColor: "#1e1b4b",
        },
      ],
    })
    const consumer = new EmbedPageConsumer("https://embeds.test", (req) => runtime.fetch(req))

    const svg = await consumer.loadImage("/badges/trust.svg")
    expect(svg.status).toBe(200)
    expect(svg.contentType).toContain("image/svg+xml")
    expect(svg.corsOrigin).toBe("*")
    expect(svg.width).toBe(220)
    expect(svg.height).toBe(64)
    expect(svg.text).toContain("Trusted Merchant")
    expect(svg.text).toContain('viewBox="0 0 220 64"')

    const png = await consumer.loadImage("/badges/seal.png")
    expect(png.status).toBe(200)
    expect(png.contentType).toBe("image/png")
    expect(png.corsOrigin).toBe("*")
    expect(png.pngValid).toBe(true)
    expect(png.width).toBe(128)
    expect(png.height).toBe(52)
  })

  test("Behavior 3: delay and failure presets let tests verify pages without or before the embed", async () => {
    const runtime = createRuntime({ clock: { now: fixedNow } })
    const consumer = new EmbedPageConsumer("https://embeds.test", (req) => runtime.fetch(req))

    // embed_unavailable -> 503
    runtime.applyPreset("embed_unavailable")
    const unavailable = await consumer.loadImage("/embed/badge.svg")
    expect(unavailable.status).toBe(503)
    expect(unavailable.corsOrigin).toBe("*")

    // Clear faults and test embed_not_found -> 404 even for configured path
    await runtime.fetch(new Request("http://emulator/__admin/faults", { method: "DELETE" }))
    runtime.applyPreset("embed_not_found")
    const forcedNotFound = await consumer.loadImage("/embed/badge.svg")
    expect(forcedNotFound.status).toBe(404)

    // rate_limited -> 429
    await runtime.fetch(new Request("http://emulator/__admin/faults", { method: "DELETE" }))
    runtime.applyPreset("rate_limited")
    const limited = await runtime.fetch(new Request("https://embeds.test/embed/badge.svg"))
    expect(limited.status).toBe(429)
    expect(limited.headers.get("retry-after")).toBe("1")

    // embed_timeout -> drops connection (rejects in-process fetch)
    await runtime.fetch(new Request("http://emulator/__admin/faults", { method: "DELETE" }))
    runtime.applyPreset("embed_timeout")
    await expect(
      runtime.fetch(new Request("https://embeds.test/embed/badge.svg")),
    ).rejects.toThrow()

    // slow_embed -> delays response
    await runtime.fetch(new Request("http://emulator/__admin/faults", { method: "DELETE" }))
    runtime.applyPreset("slow_embed")
    const started = performance.now()
    const slowRes = await runtime.fetch(new Request("https://embeds.test/embed/badge.svg"))
    const elapsed = performance.now() - started
    expect(slowRes.status).toBe(200)
    expect(elapsed).toBeGreaterThanOrEqual(450)

    // Verify all declared presets are registered
    const presetsRes = await runtime.fetch(new Request("http://emulator/__admin/faults/presets"))
    const presetsJson = (await presetsRes.json()) as { presets: Array<{ name: string }> }
    const names = new Set(presetsJson.presets.map((p) => p.name))
    for (const presetName of Object.keys(EMBEDS_PRESETS)) {
      expect(names.has(presetName)).toBe(true)
    }
  })

  test("Behavior 4: unknown paths return 404 with CORS headers and are logged", async () => {
    const runtime = createRuntime({ clock: { now: fixedNow } })
    const consumer = new EmbedPageConsumer("https://embeds.test", (req) => runtime.fetch(req))

    const missing = await consumer.loadImage("/embed/typo-badge.svg")
    expect(missing.status).toBe(404)
    expect(missing.corsOrigin).toBe("*")

    const logRes = await runtime.fetch(new Request("http://emulator/__admin/embed-requests"))
    const logJson = (await logRes.json()) as {
      requests: Array<{ path: string; status: number; matched: boolean }>
    }
    expect(logJson.requests).toHaveLength(1)
    expect(logJson.requests[0]).toMatchObject({
      path: "/embed/typo-badge.svg",
      status: 404,
      matched: false,
    })
  })
})

describe("Host scoping, admin CRUD, CORS, namespaces, and boot settings", () => {
  test("matches embeds by (host, path) with wildcard fallback", async () => {
    const runtime = createRuntime({
      clock: { now: fixedNow },
      settings: {
        seedDefaults: false,
        embeds: [
          {
            host: "trust.vendor.test",
            path: "/badge.svg",
            kind: "image",
            width: 100,
            height: 40,
            text: "Trust Host",
          },
          {
            path: "/badge.svg",
            kind: "image",
            width: 80,
            height: 30,
            text: "Fallback Host",
          },
        ],
      },
    })

    const trustConsumer = new EmbedPageConsumer("http://emulator", (req) => runtime.fetch(req))
    const matchedHost = await trustConsumer.loadImage("/badge.svg", {
      host: "trust.vendor.test:443",
    })
    expect(matchedHost.status).toBe(200)
    expect(matchedHost.text).toContain("Trust Host")
    expect(matchedHost.width).toBe(100)

    const fallbackHost = await trustConsumer.loadImage("/badge.svg", {
      host: "other.vendor.test",
    })
    expect(fallbackHost.status).toBe(200)
    expect(fallbackHost.text).toContain("Fallback Host")
    expect(fallbackHost.width).toBe(80)
  })

  test("supports admin CRUD for embeds and request logs with namespace isolation", async () => {
    const runtime = createRuntime({ clock: { now: fixedNow } })

    // Default embeds exist in default namespace
    const listRes = await runtime.fetch(new Request("http://emulator/__admin/embeds"))
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as { embeds: Array<{ path: string }> }
    expect(listBody.embeds.map((e) => e.path)).toContain("/embed/badge.svg")

    // Add custom embed in namespace "tenant-a"
    const putRes = await runtime.fetch(
      new Request("http://emulator/__admin/embeds", {
        method: "PUT",
        headers: {
          "content-type": "application/json",
          "x-emulates-namespace": "tenant-a",
        },
        body: JSON.stringify({
          path: "/custom/seal.svg",
          kind: "image",
          width: 140,
          height: 44,
          text: "Tenant A Seal",
        }),
      }),
    )
    expect(putRes.status).toBe(200)

    // Visible in tenant-a (via header and via /__admin/ns/ path carrier)
    const hitHeader = await runtime.fetch(
      new Request("http://emulator/custom/seal.svg", {
        headers: { "x-emulates-namespace": "tenant-a" },
      }),
    )
    expect(hitHeader.status).toBe(200)
    expect(await hitHeader.text()).toContain("Tenant A Seal")

    const hitPathNs = await runtime.fetch(
      new Request("http://emulator/__admin/ns/tenant-a/custom/seal.svg"),
    )
    expect(hitPathNs.status).toBe(200)

    // Absent in tenant-b
    const missOther = await runtime.fetch(
      new Request("http://emulator/custom/seal.svg", {
        headers: { "x-emulates-namespace": "tenant-b" },
      }),
    )
    expect(missOther.status).toBe(404)

    // Request log is scoped per namespace and clearable
    const reqsA = await runtime.fetch(
      new Request("http://emulator/__admin/embed-requests?path=/custom/seal.svg", {
        headers: { "x-emulates-namespace": "tenant-a" },
      }),
    )
    const reqsAJson = (await reqsA.json()) as { requests: unknown[] }
    expect(reqsAJson.requests).toHaveLength(2)

    const clearReqs = await runtime.fetch(
      new Request("http://emulator/__admin/embed-requests", {
        method: "DELETE",
        headers: { "x-emulates-namespace": "tenant-a" },
      }),
    )
    expect(clearReqs.status).toBe(200)
    expect((await clearReqs.json()) as { deleted: number }).toEqual({ deleted: 2 })

    // Delete one embed by path
    const delOne = await runtime.fetch(
      new Request("http://emulator/__admin/embeds?path=/custom/seal.svg", {
        method: "DELETE",
        headers: { "x-emulates-namespace": "tenant-a" },
      }),
    )
    expect(delOne.status).toBe(200)
    const afterDel = await runtime.fetch(
      new Request("http://emulator/custom/seal.svg", {
        headers: { "x-emulates-namespace": "tenant-a" },
      }),
    )
    expect(afterDel.status).toBe(404)
  })

  test("answers HEAD and OPTIONS CORS preflight and validates boot settings", async () => {
    const runtime = createRuntime({ clock: { now: fixedNow } })

    const headRes = await runtime.fetch(
      new Request("https://embeds.test/embed/badge.png", { method: "HEAD" }),
    )
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get("content-type")).toBe("image/png")
    expect(headRes.headers.get("access-control-allow-origin")).toBe("*")
    expect(Number(headRes.headers.get("content-length"))).toBeGreaterThan(0)
    expect((await headRes.arrayBuffer()).byteLength).toBe(0)

    const optionsRes = await runtime.fetch(
      new Request("https://embeds.test/embed/widget.js", { method: "OPTIONS" }),
    )
    expect(optionsRes.status).toBe(204)
    expect(optionsRes.headers.get("access-control-allow-origin")).toBe("*")
    expect(optionsRes.headers.get("access-control-allow-methods")).toContain("GET")

    // Health route remains reserved under /__admin even with /{path} catch-all
    const health = await runtime.fetch(new Request("http://emulator/__admin/health"))
    expect(health.status).toBe(200)

    // parseBootSettings validation
    expect(parseBootSettings({ seedDefaults: false, embeds: [] })).toEqual({
      seedDefaults: false,
      embeds: [],
    })
    expect(() => parseBootSettings("bad")).toThrow("settings must be a JSON object")
    expect(() => parseBootSettings({ seedDefaults: "yes" })).toThrow("settings.seedDefaults")
    expect(() => parseBootSettings({ embeds: [{ path: "/x.svg", kind: "invalid" }] })).toThrow(
      "settings.embeds[0].kind",
    )
    expect(serveTarget.defaultPort).toBe(DEFAULT_PORT)
    expect(serveTarget.parseSettings?.({ seedDefaults: true })).toEqual({ seedDefaults: true })
  })
})

describe("HTTP server", () => {
  test("serves embeds, admin routes, and 404s over real HTTP", async () => {
    const server = await createServer({ clock: { now: fixedNow } })
    try {
      const consumer = new EmbedPageConsumer(server.url)
      const badge = await consumer.loadImage("/embed/badge.png")
      expect(badge.status).toBe(200)
      expect(badge.pngValid).toBe(true)
      expect(badge.width).toBe(160)
      expect(badge.height).toBe(48)

      const widget = await consumer.loadScriptWidget("/embed/widget.js")
      expect(widget.scriptStatus).toBe(200)
      expect(widget.iframeStatus).toBe(200)
      expect(widget.iframe?.height).toBe("240")

      const unknown = await fetch(`${server.url}/does/not/exist.js`)
      expect(unknown.status).toBe(404)
      expect(unknown.headers.get("access-control-allow-origin")).toBe("*")
    } finally {
      await server.close()
    }
  })
})
