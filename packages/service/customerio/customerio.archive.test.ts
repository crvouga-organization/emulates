import { describe, expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

const harness = () => {
  const runtime = createRuntime({ seed: 42 })
  runtime.clock.freeze()
  const call = (path: string, body?: unknown, method = body === undefined ? "GET" : "POST") =>
    runtime.fetch(
      new Request(`http://mock.test${path}`, {
        method,
        headers: { authorization: "Bearer fixture", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  const send = async (disable = false) => {
    const response = await call("/v1/send/email", {
      transactional_message_id: 1,
      identifiers: { id: "one" },
      to: "one@example.com",
      disable_message_retention: disable,
      message_data: { body: "never render this" },
    })
    expect(response.status).toBe(200)
    return ((await response.json()) as { delivery_id: string }).delivery_id
  }
  const seed = (id: string) =>
    call(`/__admin/deliveries/${id}/archive`, { body: "<p>Sample</p>", subject: "Hello" }, "PUT")
  const archive = (id: string) => call(`/v1/messages/${id}/archived_message`)
  return { call, send, seed, archive }
}

describe("archived deliveries (#1189)", () => {
  test("requires a retained delivery and an explicit copy, with live metrics", async () => {
    const { call, send, seed, archive } = harness()
    const id = await send()
    expect((await archive(id)).status).toBe(404)
    expect((await seed(id)).ok).toBe(true)
    expect((await call(`/__admin/deliveries/${id}`, { state: "delivered" })).ok).toBe(true)
    const metadata = (await (await call(`/v1/messages/${id}`)).json()) as {
      message: { metrics: Record<string, number> }
    }
    expect(metadata.message.metrics.delivered).toEqual(expect.any(Number))
    expect(await (await archive(id)).json()).toEqual({
      archived_message: {
        id,
        body: "<p>Sample</p>",
        subject: "Hello",
        recipient: "one@example.com",
        forgotten: false,
        metrics: metadata.message.metrics,
      },
    })
    await call("/__admin/settings", { retainMessageDataForTests: true }, "PUT")
    const disabled = await send(true)
    for (const missing of [disabled, "missing"]) {
      expect((await seed(missing)).status).toBe(404)
      expect((await archive(missing)).status).toBe(404)
    }
    expect((await call(`/v1/messages/${disabled}`)).status).toBe(200)
    await call("/__admin/reset", {})
    expect((await archive(await send())).status).toBe(404)
  })

  test("daily quota counts only archive reads and resets on the namespace clock", async () => {
    const { call, send, seed, archive } = harness()
    const id = await send()
    await seed(id)
    expect((await call("/__admin/archive-quota", { remaining: 1 }, "PUT")).ok).toBe(true)
    const last = await archive(id)
    expect(last.status).toBe(200)
    expect(last.headers.get("X-RateLimit-Limit")).toBe("100")
    expect(last.headers.get("X-RateLimit-Remaining")).toBe("0")
    const throttled = await archive(id)
    expect(throttled.status).toBe(429)
    expect(throttled.headers.has("Retry-After")).toBe(false)
    expect(await throttled.json()).toMatchObject({ errors: [{ status: "429" }] })
    expect((await call(`/v1/messages/${id}`)).status).toBe(200)
    expect((await call(`/__admin/ns/other/v1/messages/${id}/archived_message`)).status).toBe(404)
    await call("/__admin/namespace-clock", { advance: 86_400_000 })
    const nextDay = await archive(id)
    expect(nextDay.status).toBe(200)
    expect(nextDay.headers.get("X-RateLimit-Remaining")).toBe("99")
  })
})
