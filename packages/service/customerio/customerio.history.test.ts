import { expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

const fixture = () => {
  const runtime = createRuntime()
  runtime.clock.freeze()
  const call = async (path: string, body?: unknown, namespace = "a", status = 200) => {
    const response = await runtime.fetch(
      new Request(`http://mock.test${path}`, {
        method: body === undefined ? "GET" : path === "/__admin/settings" ? "PUT" : "POST",
        headers: {
          "content-type": "application/json",
          "x-mockingbird-namespace": namespace,
          authorization: ["/v1/identify", "/v1/track"].includes(path)
            ? `Basic ${btoa("fixture:")}`
            : "Bearer fixture",
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
    expect(response.status).toBe(status)
    return response.json()
  }
  const identify = (userId: string, email = `${userId}@example.com`) =>
    call("/v1/identify", { userId, traits: { email } })
  const send = async (id: string, transactional_message_id = 1) =>
    (
      await call("/v1/send/email", {
        transactional_message_id,
        identifiers: { id },
        to: `${id}@example.com`,
        disable_message_retention: true,
        message_data: { private: "hidden" },
      })
    ).delivery_id
  return { call, identify, send }
}

test("email lookup reflects duplicate addresses, namespaces and changed traits", async () => {
  const { call, identify } = fixture()
  const path = "/v1/customers?email=one%2Btag%40example.com"
  await identify("one", "one+tag@example.com")
  await identify("two", "one+tag@example.com")
  const { customer } = await call("/v1/customers/one/attributes")
  const { results } = await call(path)
  expect(results).toHaveLength(2)
  expect(results[0]).toEqual(customer.identifiers)
  expect(await call(path, undefined, "b")).toEqual({ results: [] })
  await identify("one")
  expect((await call(path)).results).toEqual([results[1]])
  expect((await call("/v1/customers?email=one%40example.com")).results[0].cio_id).toBe(
    customer.identifiers.cio_id,
  )
})

test("same-second message cursors scope by person and template and share failure state", async () => {
  const { call, identify, send } = fixture()
  await identify("one")
  await identify("two")
  expect(await call("/v1/customers/one/messages")).toEqual({ messages: [] })
  await call("/v1/customers/missing/messages", undefined, "a", 404)
  const first = await send("one")
  const other = await send("two", 2)
  const last = await send("one")
  await call(`/__admin/deliveries/${last}`, { state: "failed" })
  const { message } = await call(`/v1/messages/${last}`)
  expect(message).toMatchObject({
    id: last,
    customer_id: "one",
    failure_message: "failed",
    recipient: "one@example.com",
    type: "email",
  })
  const { customer } = await call("/v1/customers/one/attributes")
  for (const path of [
    `/v1/customers/${customer.identifiers.cio_id}/messages?id_type=cio_id`,
    "/v1/customers/one%40example.com/messages?id_type=email",
    "/v1/transactional/1/messages?start_ts=0",
  ]) {
    const page = await call(`${path}&limit=1`)
    expect(page.messages).toEqual([message])
    expect(JSON.stringify(page)).not.toContain("hidden")
    const result = await call(`${path}&start=${encodeURIComponent(page.next)}`)
    expect(result.messages.map((m: { id: string }) => m.id)).toEqual([first])
    expect(result.next).toBeUndefined()
  }
  expect((await call("/v1/messages?limit=1")).messages).toEqual([message])
  expect((await call("/v1/transactional/2/messages")).messages[0].id).toBe(other)
  for (const path of ["/v1/messages", "/v1/transactional/1/messages"])
    expect((await call(`${path}?metric=failed`)).messages).toEqual([message])
  expect((await call(`/v1/customers/one/messages?end_ts=${message.created - 1}`)).messages).toEqual(
    [],
  )
  await call("/__admin/namespace-clock", { advance: 200 * 86400000 })
  expect((await call("/v1/messages?start_ts=0")).messages).toEqual([])
  expect(
    (await call(`/v1/customers/one/messages?start_ts=${message.created}&end_ts=${message.created}`))
      .messages,
  ).toHaveLength(2)
})

test("activity filters precede pagination, hide duplicates and honor visibility without hiding raw events", async () => {
  const { call, identify, send } = fixture()
  await call("/__admin/settings", { statusVisibleAfterMs: 1000 })
  await identify("one")
  await identify("two")
  for (const [messageId, userId, event] of [
    ["a", "one", "sample"],
    ["b", "two", "sample"],
    ["c", "one", "other"],
    ["d", "one", "sample"],
    ["d", "one", "sample"],
  ]) {
    await call("/v1/track", { userId, event, messageId, properties: { messageId } })
  }
  const id = await send("one")
  expect((await call("/__admin/cdp/events?type=track")).events).toHaveLength(5)
  expect((await call("/v1/activities")).activities).toEqual([])
  expect((await call("/v1/customers/one/messages")).messages).toEqual([])
  await call("/__admin/namespace-clock", { advance: 1000 })
  expect((await call("/v1/customers/one/messages")).messages[0].id).toBe(id)
  const path = "/v1/activities?customer_id=one&type=event&name=sample&limit=1"
  const page = await call(path)
  const second = await call(`${path}&start=${encodeURIComponent(page.next)}`)
  expect(second.next).toBeUndefined()
  const person = await call("/v1/customers/one/activities?type=event&name=sample")
  expect(person.activities).toEqual([...page.activities, ...second.activities])
  expect(person.activities[0]).toMatchObject({
    customer_id: "one",
    type: "event",
    name: "sample",
    timestamp: expect.any(Number),
    data: { messageId: "d" },
  })
  expect(person.activities[0].id).not.toBe(person.activities[1].id)
  expect((await call("/v1/activities?type=attempted_email")).activities[0].delivery_id).toBe(id)
})
