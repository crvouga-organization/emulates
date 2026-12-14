import { describe, expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

const harness = async () => {
  const runtime = createRuntime()
  const call = (path: string, body?: unknown, method = "GET", language = "") =>
    runtime.fetch(
      new Request(`http://mock.test${path}`, {
        method,
        headers: {
          authorization: path === "/v1/identify" ? `Basic ${btoa("fixture:")}` : "Bearer fixture",
          "content-type": "application/json",
          "accept-language": language,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  const put = async (path: string, body: unknown) => {
    expect((await call(`/__admin/${path}`, body, "PUT")).ok).toBe(true)
  }
  await put("content", {
    subscription_headers: [
      {
        title: "Preferences",
        subtitle: "Choose topics",
        translations: { fr: { title: "Choix" }, de: { title: "Auswahl" } },
      },
    ],
    topics: [
      { id: 4, name: "Offers", description: "Sales", translations: { fr: { name: "Offres" } } },
      { id: 5, name: "Product" },
      { id: 6, name: "News" },
    ],
  })
  const identify = await call(
    "/v1/identify",
    {
      userId: "one",
      traits: {
        email: "one@example.com",
        cio_subscription_preferences: { topics: { topic_4: false, "5": true } },
      },
    },
    "POST",
  )
  expect(identify.status).toBe(200)
  await put("profiles/two", { preferences: { topics: { topic_4: true } } })
  const read = async (id: string, query = "", language = "") => {
    const response = await call(
      `/v1/customers/${id}/subscription_preferences${query}`,
      undefined,
      "GET",
      language,
    )
    expect(response.status).toBe(200)
    return ((await response.json()) as { customer: Record<string, unknown> }).customer
  }
  const report = async (metric: string, preferences?: unknown) => {
    const response = await call(
      "/__admin/reporting-events",
      { userId: "one", metric, preferences },
      "POST",
    )
    expect(response.status).toBe(201)
  }
  return { call, read, report }
}

describe("person subscription preferences (#1184)", () => {
  test("reporting events change the requested topic independently of global unsubscribe", async () => {
    const { call, read, report } = await harness()
    const one = (await (await call("/__admin/profiles/one")).json()) as { cioId: string }
    const initial = await read("one")
    expect(initial).toEqual({
      id: "one",
      identifiers: { id: "one", cio_id: one.cioId, email: "one@example.com" },
      unsubscribed: false,
      header: { title: "Preferences", subtitle: "Choose topics" },
      topics: [
        { id: "4", name: "Offers", description: "Sales", subscribed: false },
        { id: "5", name: "Product", subscribed: true },
        { id: "6", name: "News" },
      ],
    })
    await report("cio_subscription_preferences_changed", { topics: { "5": false } })
    const updated = await read(one.cioId, "?id_type=cio_id")
    expect(updated.topics).toEqual([
      { id: "4", name: "Offers", description: "Sales", subscribed: false },
      { id: "5", name: "Product", subscribed: false },
      { id: "6", name: "News" },
    ])
    await report("unsubscribed")
    expect(await read("one")).toEqual({ ...updated, unsubscribed: true })
    expect((await read("two")).unsubscribed).toBe(false)
    expect((await call("/v1/customers/missing/subscription_preferences")).status).toBe(404)
  })

  test("language and browser fallback translate only the requested profile's display text", async () => {
    const { read } = await harness()
    const first = await read("one", "?language=fr", "de")
    expect(first.header).toEqual({ title: "Choix", subtitle: "Choose topics" })
    const second = await read("two", "", "de;q=0.3, fr-CA;q=0.8")
    expect(second.header).toEqual(first.header)
    expect(second.topics).toEqual([
      { id: "4", name: "Offres", description: "Sales", subscribed: true },
      { id: "5", name: "Product" },
      { id: "6", name: "News" },
    ])
    expect((await read("two", "?language=it")).header).toEqual({
      title: "Preferences",
      subtitle: "Choose topics",
    })
  })
})
