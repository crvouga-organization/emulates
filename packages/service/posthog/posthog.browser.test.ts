import { describe, expect, test } from "bun:test"
import { gzipSync } from "node:zlib"
import { createRuntime, PostHogAPI, STATIC_SCRIPTS } from "./src/index.js"
import { createServer, posthogDistAssets } from "./src/server.js"

const HOST = "http://posthog.mock"
const ORIGIN = "https://app.test"

const harness = (options?: Parameters<typeof createRuntime>[0]) => {
  const runtime = createRuntime(options)
  const call = (path: string, init: RequestInit = {}) =>
    runtime.fetch(new Request(`${HOST}${path}`, init))
  const admin = (path: string, body?: unknown, method = body === undefined ? "GET" : "PUT") =>
    call(`/__admin${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
  return { runtime, call, admin }
}

describe("#1316: CORS preflight and response headers", () => {
  test("OPTIONS preflight answers 200 and echoes Origin, credentials, methods and headers", async () => {
    const { call } = harness()
    const flagsPreflight = await call("/flags/?v=2", {
      method: "OPTIONS",
      headers: {
        origin: ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type",
      },
    })
    expect(flagsPreflight.status).toBe(200)
    expect(flagsPreflight.headers.get("access-control-allow-origin")).toBe(ORIGIN)
    expect(flagsPreflight.headers.get("access-control-allow-credentials")).toBe("true")
    expect(flagsPreflight.headers.get("access-control-allow-methods")).toBe("GET,POST,OPTIONS,HEAD")
    expect(flagsPreflight.headers.get("access-control-allow-headers")).toBe("content-type")
    expect(flagsPreflight.headers.get("vary")).toContain("Origin")

    // /e/ omits HEAD per live oracle
    const capturePreflight = await call("/e/", {
      method: "OPTIONS",
      headers: {
        origin: ORIGIN,
        "access-control-request-method": "POST",
        "access-control-request-headers": "content-type, x-custom",
      },
    })
    expect(capturePreflight.status).toBe(200)
    expect(capturePreflight.headers.get("access-control-allow-origin")).toBe(ORIGIN)
    expect(capturePreflight.headers.get("access-control-allow-credentials")).toBe("true")
    expect(capturePreflight.headers.get("access-control-allow-methods")).toBe("GET,POST,OPTIONS")
    expect(capturePreflight.headers.get("access-control-allow-headers")).toBe(
      "content-type, x-custom",
    )

    // Covers /i/v0/e/, /s/, /array/*, /static/*, and namespace-prefixed paths
    for (const path of [
      "/i/v0/e/",
      "/s/?compression=gzip-js",
      "/array/phc_abc/config",
      "/static/array.js",
      "/__admin/ns/w1/flags/?v=2",
    ]) {
      const res = await call(path, {
        method: "OPTIONS",
        headers: { origin: ORIGIN, "access-control-request-method": "POST" },
      })
      expect(res.status).toBe(200)
      expect(res.headers.get("access-control-allow-origin")).toBe(ORIGIN)
      expect(res.headers.get("access-control-allow-credentials")).toBe("true")
    }

    // Unknown paths still 404 on OPTIONS
    expect((await call("/nope", { method: "OPTIONS", headers: { origin: ORIGIN } })).status).toBe(
      404,
    )
  })

  test("normal and faulted responses carry CORS headers", async () => {
    const { call, admin } = harness()
    const normal = await call("/flags/?v=2", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ token: "phc_test", distinct_id: "u1" }),
    })
    expect(normal.status).toBe(200)
    expect(normal.headers.get("access-control-allow-origin")).toBe(ORIGIN)
    expect(normal.headers.get("access-control-allow-credentials")).toBe("true")

    const staticRes = await call("/static/surveys.js", { headers: { origin: ORIGIN } })
    expect(staticRes.status).toBe(200)
    expect(staticRes.headers.get("access-control-allow-origin")).toBe(ORIGIN)

    // Faulted 500 responses still carry CORS headers so browsers observe the 500
    await admin("/faults", { preset: "flags_5xx", count: 1 }, "POST")
    const faulted = await call("/flags/?v=2", {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ token: "phc_test", distinct_id: "u1" }),
    })
    expect(faulted.status).toBe(500)
    expect(faulted.headers.get("access-control-allow-origin")).toBe(ORIGIN)
    expect(faulted.headers.get("access-control-allow-credentials")).toBe("true")

    // Direct PostHogAPI usage also handles preflight + CORS headers
    const api = new PostHogAPI()
    const directPreflight = await api.fetch(
      new Request(`${HOST}/flags/?v=2`, { method: "OPTIONS", headers: { origin: ORIGIN } }),
    )
    expect(directPreflight.status).toBe(200)
    expect(directPreflight.headers.get("access-control-allow-origin")).toBe(ORIGIN)
  })
})

describe("#1319: lazy-loaded posthog-js static scripts", () => {
  test("every static script answers 200 with JS content type (unversioned, versioned, and /array/{token}/array.js)", async () => {
    const { call } = harness()
    for (const script of STATIC_SCRIPTS) {
      for (const path of [`/static/${script}`, `/static/1.433.2/${script}`]) {
        const res = await call(path)
        expect(res.status).toBe(200)
        expect(res.headers.get("content-type")).toContain("javascript")
        const body = await res.text()
        expect(body.length).toBeGreaterThan(0)
        // Must parse cleanly as JavaScript without throwing
        expect(() => new Function(body)).not.toThrow()
      }
    }

    const tokenArray = await call("/array/phc_token123/array.js")
    expect(tokenArray.status).toBe(200)
    expect(tokenArray.headers.get("content-type")).toContain("javascript")

    // Unknown static scripts return 404
    expect((await call("/static/unknown-script.js")).status).toBe(404)
    expect((await call("/static/1.433.2/unknown-script.js")).status).toBe(404)
  })

  test("/static/array.js drains queued snippet posthog.init and method calls", async () => {
    const { call, admin } = harness()
    await admin("/flags/beta-ui", { default: true })
    const script = await (await call("/static/array.js")).text()

    const capturedRequests: { url: string; body: unknown }[] = []
    const pending: Promise<Response>[] = []
    const mockFetch = (url: string, init?: RequestInit) => {
      capturedRequests.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined })
      const promise = call(new URL(url).pathname + new URL(url).search, init)
      pending.push(promise)
      return promise
    }

    // Simulate the standard PostHog HTML snippet queue before array.js loads
    const queued: unknown[] & { _i?: unknown[] } = []
    let loadedCalledWith: unknown
    queued._i = [
      [
        "phc_snippet",
        {
          api_host: HOST,
          loaded: (ph: unknown) => {
            loadedCalledWith = ph
          },
        },
        "posthog",
      ],
    ]
    queued.push(["identify", "user-42"])
    queued.push(["capture", "snippet_event", { source: "queue" }])

    const sandbox: { posthog?: unknown } = { posthog: queued }
    new Function("window", "fetch", script)(sandbox, mockFetch)
    await Promise.all(pending)

    expect(loadedCalledWith).toBe(sandbox.posthog)
    const ph = sandbox.posthog as { __loaded: boolean; get_distinct_id: () => string }
    expect(ph.__loaded).toBe(true)
    expect(ph.get_distinct_id()).toBe("user-42")
    expect(capturedRequests.some((r) => r.url.includes("/flags/?v=2"))).toBe(true)
    expect(capturedRequests.some((r) => r.url.includes("/e/"))).toBe(true)

    const events = (await (await admin("/events?distinct_id=user-42")).json()) as {
      events: { event: string }[]
    }
    expect(events.events.map((e) => e.event)).toEqual(["$identify", "snippet_event"])
  })

  test("posthogDistAssets serves real files from installed posthog-js/dist and falls back for toolbar.js", async () => {
    const server = await createServer({ usePostHogJsDist: true })
    try {
      const realArray = await fetch(`${server.url}/static/array.js`)
      expect(realArray.status).toBe(200)
      expect(realArray.headers.get("content-type")).toContain("javascript")
      const arrayText = await realArray.text()
      // Real posthog-js/dist/array.js is > 100 KB (far larger than our stub)
      expect(arrayText.length).toBeGreaterThan(50_000)

      const realRecorder = await fetch(`${server.url}/static/lazy-recorder.js`)
      expect(realRecorder.status).toBe(200)
      expect((await realRecorder.text()).length).toBeGreaterThan(50_000)

      // toolbar.js is not in posthog-js/dist, so it falls back to the built-in stub
      const toolbar = await fetch(`${server.url}/static/toolbar.js`)
      expect(toolbar.status).toBe(200)
      expect(await toolbar.text()).toContain("toolbar.js stub")
    } finally {
      await server.close()
    }

    // Direct reader helper works with createRuntime
    const reader = posthogDistAssets()
    expect(reader("web-vitals.js")?.length).toBeGreaterThan(1_000)
    expect(reader("../package.json")).toBeUndefined()
  })
})

describe("#1320: session replay ingest and admin readback", () => {
  test("stores decoded gzip and JSON $snapshot batches when sessionRecording is enabled", async () => {
    const { call, admin } = harness({ settings: { sessionRecording: true } })

    const batch1 = [
      {
        event: "$snapshot",
        distinct_id: "user-1",
        properties: {
          token: "phc_rec",
          $session_id: "sess-abc",
          $window_id: "win-1",
          $snapshot_source: "web",
          $snapshot_data: [
            {
              type: 2,
              timestamp: 1000,
              data: {
                node: {
                  type: 0,
                  childNodes: [
                    { type: 3, textContent: "Visible heading" },
                    { type: 3, textContent: "********" },
                  ],
                },
              },
            },
          ],
        },
      },
    ]

    const batch2 = [
      {
        event: "$snapshot",
        properties: {
          token: "phc_rec",
          distinct_id: "user-1",
          $session_id: "sess-abc",
          $window_id: "win-1",
          $snapshot_data: [
            { type: 3, timestamp: 1100, data: { source: 5, text: "****" } },
            { type: 3, timestamp: 1200, data: { source: 2, x: 10, y: 20 } },
          ],
        },
      },
      {
        event: "$snapshot",
        distinct_id: "user-2",
        properties: {
          token: "phc_rec",
          $session_id: "sess-def",
          $window_id: "win-2",
          $snapshot_data: [{ type: 2, timestamp: 2000, data: { node: { type: 0 } } }],
        },
      },
    ]

    // Post batch1 as raw gzip-js and batch2 as plain JSON
    expect(
      (
        await call("/s/?compression=gzip-js", {
          method: "POST",
          headers: { "content-type": "text/plain" },
          body: gzipSync(JSON.stringify(batch1)),
        })
      ).status,
    ).toBe(200)
    expect(
      (
        await call("/s/", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(batch2),
        })
      ).status,
    ).toBe(200)

    // List all recordings
    const listRes = await admin("/recordings")
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as {
      count: number
      recordings: {
        session_id: string
        distinct_id: string
        snapshot_count: number
        batch_count: number
      }[]
    }
    expect(listBody.count).toBe(2)
    expect(listBody.recordings).toHaveLength(2)
    expect(listBody.recordings[0]).toMatchObject({
      session_id: "sess-abc",
      distinct_id: "user-1",
      snapshot_count: 3,
      batch_count: 2,
    })

    // Filter by distinct_id and session_id
    const byUser = (await (await admin("/recordings?distinct_id=user-2")).json()) as {
      recordings: { session_id: string }[]
    }
    expect(byUser.recordings.map((r) => r.session_id)).toEqual(["sess-def"])

    // Read decoded snapshots for one session
    const detailRes = await admin("/recordings/sess-abc")
    expect(detailRes.status).toBe(200)
    const detail = (await detailRes.json()) as {
      session_id: string
      distinct_id: string
      snapshots: unknown[]
      batches: unknown[]
    }
    expect(detail.session_id).toBe("sess-abc")
    expect(detail.distinct_id).toBe("user-1")
    expect(detail.snapshots).toHaveLength(3)
    expect(detail.batches).toHaveLength(2)

    // Privacy check: visible text is preserved for assertions, masked/blocked values are absent
    const serialized = JSON.stringify(detail.snapshots)
    expect(serialized).toContain("Visible heading")
    expect(serialized).toContain("********")
    expect(serialized).not.toContain("my-secret-password")

    // Unknown session returns 404
    expect((await admin("/recordings/does-not-exist")).status).toBe(404)
  })

  test("when sessionRecording is off, /s/ answers 200 and counts but stores nothing", async () => {
    const { call, admin } = harness()
    const res = await call("/s/?compression=gzip-js", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: gzipSync(
        JSON.stringify([
          {
            event: "$snapshot",
            distinct_id: "u1",
            properties: {
              token: "phc_rec",
              $session_id: "sess-off",
              $snapshot_data: [{ type: 2, data: {} }],
            },
          },
        ]),
      ),
    })
    expect(res.status).toBe(200)
    expect(await (await admin("/recordings")).json()).toEqual({ count: 1, recordings: [] })
    expect((await admin("/recordings/sess-off")).status).toBe(404)
  })
})

describe("#1321: additive per-user flag overrides and PATCH /__admin/flags/:key", () => {
  test("POST and DELETE /__admin/flags/:key/overrides preserve default and other overrides", async () => {
    const { call, admin } = harness()
    await admin("/flags/x", {
      default: false,
      overrides: [{ distinct_id: "a", value: true, payload: { tier: "a" } }],
    })

    // Add override for b without clobbering a or default
    const addB = await admin("/flags/x/overrides", { distinct_id: "b", value: "variant-b" }, "POST")
    expect(addB.status).toBe(200)
    expect(await addB.json()).toMatchObject({
      key: "x",
      default: false,
      overrides: [
        { distinct_id: "a", value: true, payload: { tier: "a" } },
        { distinct_id: "b", value: "variant-b" },
      ],
    })

    // Replace override for a in place without touching b or default
    const replaceA = await admin("/flags/x/overrides", { distinct_id: "a", value: false }, "POST")
    expect(replaceA.status).toBe(200)
    expect(await replaceA.json()).toMatchObject({
      default: false,
      overrides: [
        { distinct_id: "a", value: false },
        { distinct_id: "b", value: "variant-b" },
      ],
    })

    // Add email override and verify case-insensitive replacement
    await admin("/flags/x/overrides", { email: "Ops@Example.test", value: true }, "POST")
    await admin("/flags/x/overrides", { email: "ops@example.test", value: "beta" }, "POST")
    const afterEmail = (await (await admin("/flags/x")).json()) as {
      overrides: { distinct_id?: string; email?: string; value: unknown }[]
    }
    expect(afterEmail.overrides).toHaveLength(3)
    expect(afterEmail.overrides[2]).toEqual({ email: "ops@example.test", value: "beta" })

    // Remove override for a; b, email, and default remain
    const removeA = await admin("/flags/x/overrides", { distinct_id: "a" }, "DELETE")
    expect(removeA.status).toBe(200)
    expect(await removeA.json()).toMatchObject({
      default: false,
      overrides: [
        { distinct_id: "b", value: "variant-b" },
        { email: "ops@example.test", value: "beta" },
      ],
    })

    // Verify evaluation reflects the updated overrides and preserved default
    const evaluate = async (distinctId: string) => {
      const res = await call("/flags/?v=2", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token: "phc_t", distinct_id: distinctId }),
      })
      return (
        (await res.json()) as { flags: Record<string, { enabled: boolean; variant: unknown }> }
      ).flags.x
    }
    expect(await evaluate("a")).toMatchObject({ enabled: false, variant: null })
    expect(await evaluate("b")).toMatchObject({ enabled: true, variant: "variant-b" })
    expect(await evaluate("c")).toMatchObject({ enabled: false, variant: null })

    // Adding an override to a brand-new flag creates it with default: null
    const brandNew = await admin(
      "/flags/new-flag/overrides",
      { distinct_id: "solo", value: true },
      "POST",
    )
    expect(brandNew.status).toBe(200)
    expect(await brandNew.json()).toMatchObject({
      key: "new-flag",
      default: null,
      overrides: [{ distinct_id: "solo", value: true }],
    })
  })

  test("concurrent POST /__admin/flags/:key/overrides keeps every override", async () => {
    const { admin } = harness()
    await admin("/flags/concurrent", { default: false })
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        admin("/flags/concurrent/overrides", { distinct_id: `u-${i}`, value: true }, "POST"),
      ),
    )
    const flag = (await (await admin("/flags/concurrent")).json()) as {
      default: unknown
      overrides: { distinct_id: string }[]
    }
    expect(flag.default).toBe(false)
    expect(flag.overrides).toHaveLength(20)
    expect(new Set(flag.overrides.map((o) => o.distinct_id)).size).toBe(20)
  })

  test("PATCH /__admin/flags/:key updates only supplied fields", async () => {
    const { admin } = harness()
    await admin("/flags/p", {
      name: "Initial",
      default: false,
      payload: { a: 1 },
      overrides: [{ distinct_id: "u1", value: true }],
    })

    // Patch only default; name, payload, and overrides stay intact
    const patch1 = await admin("/flags/p", { default: true }, "PATCH")
    expect(patch1.status).toBe(200)
    expect(await patch1.json()).toMatchObject({
      key: "p",
      name: "Initial",
      default: true,
      payload: { a: 1 },
      overrides: [{ distinct_id: "u1", value: true }],
    })

    // Patch only name and active
    const patch2 = await admin("/flags/p", { name: "Renamed", active: false }, "PATCH")
    expect(patch2.status).toBe(200)
    expect(await patch2.json()).toMatchObject({
      name: "Renamed",
      active: false,
      default: true,
      payload: { a: 1 },
      overrides: [{ distinct_id: "u1", value: true }],
    })

    // PATCH on a missing flag returns 404
    expect((await admin("/flags/missing", { default: true }, "PATCH")).status).toBe(404)
  })
})
