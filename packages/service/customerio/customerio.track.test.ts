import { expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

const origin = "http://customerio.mock"
const id = "test+1@example.com"
const encodedId = "test%2B1%40example.com"
const customer = `/api/v1/customers/${encodedId}`
const basic = (siteId: string, trackKey: string) => `Basic ${btoa(`${siteId}:${trackKey}`)}`
const auth = basic("test-site", "test-track-key")
const event = { name: "form_completed", data: { locale: "es", form: { version: 2 } } }

const setup = () => {
  const runtime = createRuntime({
    trackCredentials: [
      { siteId: "test-site", trackKey: "test-track-key" },
      { siteId: "other-site", trackKey: "other-track-key" },
    ],
  })
  const read = (path: string, headers: HeadersInit = {}) =>
    runtime.fetch(new Request(origin + path, { headers }))
  const write = (method: string, path: string, body: unknown, authorization?: string) => {
    const headers = new Headers({ "content-type": "application/json" })
    if (authorization) headers.set("authorization", authorization)
    return runtime.fetch(
      new Request(origin + path, { method, headers, body: JSON.stringify(body) }),
    )
  }
  return { read, write }
}

test("Track upserts an encoded email identity and merges partial attributes", async () => {
  const { read, write } = setup()
  const created = await write("PUT", customer, { email: id, locale: "en" }, auth)
  expect(created.status).toBe(200)
  expect(await created.json()).toEqual({})
  const profile = await (await read(`/__admin/profiles/${encodedId}`)).json()
  expect(profile).toMatchObject({ id, email: id, traits: { email: id, locale: "en" } })

  expect((await write("PUT", customer, { locale: "es" }, auth)).status).toBe(200)
  expect(await (await read(`/__admin/profiles/${encodedId}`)).json()).toMatchObject({
    id,
    cioId: profile.cioId,
    email: id,
    traits: { email: id, locale: "es" },
  })
  expect(await (await read("/__admin/profiles")).json()).toMatchObject({
    profiles: [expect.objectContaining({ id })],
  })
  const attributes = await read(`/v1/customers/${encodedId}/attributes`, {
    authorization: "Bearer test-app-key",
  })
  expect(attributes.status).toBe(200)
  expect(await attributes.json()).toMatchObject({
    customer: { identifiers: { id, email: id }, attributes: { locale: "es" } },
  })
  expect((await write("POST", `${customer}/events`, event, auth)).status).toBe(200)
  const recorded = await read(`/__admin/cdp/events?userId=${encodeURIComponent(id)}&type=track`)
  expect(await recorded.json()).toMatchObject({
    events: [{ userId: id, event: event.name, properties: event.data }],
  })
})

test("Track records one named event in the shared event log for a CDP profile", async () => {
  const { read, write } = setup()
  const cdp = await write(
    "POST",
    "/v1/identify",
    { userId: "cdp-user", traits: { email: id, locale: "en" } },
    basic("cdp-key", ""),
  )
  expect(cdp.status).toBe(200)
  expect((await write("PUT", customer, { locale: "es" }, auth)).status).toBe(200)
  expect(await (await read("/__admin/profiles")).json()).toMatchObject({
    profiles: [{ id: "cdp-user", email: id, traits: { locale: "es" } }],
  })
  const sent = await write("POST", `${customer}/events`, event, auth)
  expect(sent.status).toBe(200)
  expect(await sent.json()).toEqual({})
  const path = "/__admin/cdp/events?userId=cdp-user&type=track&event=form_completed"
  expect(await (await read(path)).json()).toMatchObject({
    events: [{ type: "track", userId: "cdp-user", event: event.name, properties: event.data }],
  })
})

test("Track rejects missing, malformed and mismatched credentials before storing writes", async () => {
  const { read, write } = setup()
  for (const authorization of [
    undefined,
    "Basic !!!",
    "Bearer test-track-key",
    basic("test-site", ""),
    basic("wrong-site", "test-track-key"),
    basic("test-site", "other-track-key"),
  ]) {
    expect((await write("PUT", customer, { email: id }, authorization)).status).toBe(401)
    expect((await write("POST", `${customer}/events`, event, authorization)).status).toBe(401)
  }
  expect(await (await read("/__admin/profiles")).json()).toEqual({ profiles: [] })
  expect(await (await read("/__admin/cdp/events")).json()).toEqual({ events: [] })
})

test("Track rejects malformed payloads without changing shared state", async () => {
  const { read, write } = setup()
  expect((await write("PUT", customer, [], auth)).status).toBe(400)
  for (const body of [{}, { name: " " }, { name: event.name, data: [] }]) {
    expect((await write("POST", `${customer}/events`, body, auth)).status).toBe(400)
  }
  expect(await (await read("/__admin/profiles")).json()).toEqual({ profiles: [] })
  expect(await (await read("/__admin/cdp/events")).json()).toEqual({ events: [] })
})
