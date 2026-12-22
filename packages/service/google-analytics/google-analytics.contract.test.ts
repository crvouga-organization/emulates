import { describe, expect, test } from "bun:test"
import { createRuntime, GOOGLE_ANALYTICS_PRESETS } from "./src/index.js"

const BASE = "https://analytics.emulates.test"

describe("GoogleAnalyticsRuntime contract", () => {
  test("health and admin state routes respond", async () => {
    const runtime = createRuntime()
    const health = await runtime.fetch(new Request(`${BASE}/__admin/health`))
    expect(health.status).toBe(200)

    const state = await runtime.fetch(new Request(`${BASE}/__admin/state`))
    expect(state.status).toBe(200)
    const body = (await state.json()) as { collections: Array<{ name: string }> }
    const names = body.collections.map((c) => c.name)
    expect(names).toContain("events")
    expect(names).toContain("conversions")
  })

  test("namespace isolation via header, path prefix, and api_secret credential", async () => {
    const runtime = createRuntime()

    // Header namespace
    await runtime.fetch(
      new Request(`${BASE}/g/collect?tid=G-NS1&en=page_view`, {
        method: "POST",
        headers: { "x-emulates-namespace": "ns-a" },
      }),
    )
    await runtime.fetch(
      new Request(`${BASE}/g/collect?tid=G-NS2&en=purchase`, {
        method: "POST",
        headers: { "x-emulates-namespace": "ns-b" },
      }),
    )

    const aEvents = (await (
      await runtime.fetch(
        new Request(`${BASE}/__admin/events`, { headers: { "x-emulates-namespace": "ns-a" } }),
      )
    ).json()) as { events: Array<{ eventName: string }> }
    const bEvents = (await (
      await runtime.fetch(
        new Request(`${BASE}/__admin/events`, { headers: { "x-emulates-namespace": "ns-b" } }),
      )
    ).json()) as { events: Array<{ eventName: string }> }

    expect(aEvents.events.map((e) => e.eventName)).toEqual(["page_view"])
    expect(bEvents.events.map((e) => e.eventName)).toEqual(["purchase"])

    // Path prefix namespace
    await runtime.fetch(
      new Request(`${BASE}/__admin/ns/ns-c/g/collect?tid=G-NS3&en=sign_up`, {
        method: "POST",
      }),
    )
    const cEvents = (await (
      await runtime.fetch(
        new Request(`${BASE}/__admin/events`, { headers: { "x-emulates-namespace": "ns-c" } }),
      )
    ).json()) as { events: Array<{ eventName: string }> }
    expect(cEvents.events.map((e) => e.eventName)).toEqual(["sign_up"])

    // Credential namespace (api_secret)
    await runtime.fetch(
      new Request(`${BASE}/__admin/credentials`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ credentials: { secret_team_d: "ns-d" } }),
      }),
    )
    await runtime.fetch(
      new Request(`${BASE}/mp/collect?measurement_id=G-NS4&api_secret=secret_team_d`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "1.2", events: [{ name: "login" }] }),
      }),
    )
    const dEvents = (await (
      await runtime.fetch(
        new Request(`${BASE}/__admin/events`, { headers: { "x-emulates-namespace": "ns-d" } }),
      )
    ).json()) as { events: Array<{ eventName: string }> }
    expect(dEvents.events.map((e) => e.eventName)).toEqual(["login"])
  })

  test("all named fault presets trigger expected statuses with CORS headers", async () => {
    const runtime = createRuntime()
    const presetsRes = await runtime.fetch(new Request(`${BASE}/__admin/faults/presets`))
    const presetsBody = (await presetsRes.json()) as {
      presets: Array<{ name: string }>
    }
    const presetNames = presetsBody.presets.map((p) => p.name)
    for (const name of Object.keys(GOOGLE_ANALYTICS_PRESETS)) {
      expect(presetNames).toContain(name)
    }

    await runtime.applyPreset("collect_5xx", undefined, { count: 1 })
    const r500 = await runtime.fetch(
      new Request(`${BASE}/g/collect?tid=G-1&en=page_view`, {
        method: "POST",
        headers: { origin: "https://app.test" },
      }),
    )
    expect(r500.status).toBe(500)
    expect(r500.headers.get("access-control-allow-origin")).toBe("https://app.test")

    await runtime.fetch(new Request(`${BASE}/__admin/faults`, { method: "DELETE" }))
    await runtime.applyPreset("rate_limited", undefined, { count: 1 })
    const r429 = await runtime.fetch(
      new Request(`${BASE}/mp/collect?measurement_id=G-1&api_secret=s`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_id: "1.2", events: [{ name: "test" }] }),
      }),
    )
    expect(r429.status).toBe(429)
    expect(r429.headers.get("retry-after")).toBe("1")

    await runtime.applyPreset("gtag_unavailable", undefined, { count: 1 })
    const r503 = await runtime.fetch(new Request(`${BASE}/gtag/js?id=G-1`))
    expect(r503.status).toBe(503)

    await runtime.applyPreset("conversion_5xx", undefined, { count: 1 })
    const rConv = await runtime.fetch(new Request(`${BASE}/pagead/viewthroughconversion/123/`))
    expect(rConv.status).toBe(500)
  })

  test("request journal records metadata without storing request bodies", async () => {
    const runtime = createRuntime()
    await runtime.fetch(
      new Request(`${BASE}/mp/collect?measurement_id=G-J1&api_secret=s`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          client_id: "1.2",
          events: [{ name: "secret_event", params: { note: "sensitive-payload-marker" } }],
        }),
      }),
    )

    const journalRes = await runtime.fetch(new Request(`${BASE}/__admin/requests`))
    const journalText = await journalRes.text()
    expect(journalText).not.toContain("sensitive-payload-marker")
  })
})
