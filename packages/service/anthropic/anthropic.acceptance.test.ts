import { expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

test("rate limit before streaming, isolated keys, clock recovery and structured tool input", async () => {
  let now = 0
  const runtime = createRuntime({
    clock: { now: () => now },
    fixture: { accounts: [{ key: "a", models: [{ model: "m", until: 5000 }] }, { key: "b" }] },
  })
  const call = (key: string, ns = "default") =>
    runtime.fetch(
      new Request("http://local/v1/messages?beta=true", {
        method: "POST",
        headers: {
          "x-api-key": key,
          "anthropic-version": "2023-06-01",
          "anthropic-beta": "tools",
          "x-mockingbird-namespace": ns,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "m",
          max_tokens: 500,
          messages: [{ role: "user", content: "private prompt" }],
          stream: true,
          tools: [{ name: "StructuredOutput", input_schema: { type: "object" } }],
        }),
      }),
    )
  expect((await call("wrong")).status).toBe(401)
  const denied = await call("a")
  expect(denied.status).toBe(429)
  expect(denied.headers.get("retry-after")).toBe("5")
  expect((await denied.json()).error.type).toBe("rate_limit_error")
  expect((await call("b")).status).toBe(200)
  now = 5001
  const stream = await call("a")
  expect(stream.headers.get("content-type")).toBe("text/event-stream")
  const events = (await stream.text())
    .split("\n")
    .filter((s) => s.startsWith("data: "))
    .map((s) => JSON.parse(s.slice(5)))
  expect(events.map((e) => e.type)).toEqual([
    "message_start",
    "content_block_start",
    "content_block_delta",
    "content_block_delta",
    "content_block_stop",
    "message_delta",
    "message_stop",
  ])
  expect(JSON.parse(events.map((e) => e.delta?.partial_json).join(""))).toEqual({
    reply: "Recovered",
  })
  expect(events[5].delta.stop_reason).toBe("tool_use")
  await call("a", "other")
  await runtime.reset("other")
  expect(runtime.instance("other").attempts.count()).toBe(0)
  expect(runtime.instance().attempts.count()).toBe(2)
  expect(JSON.stringify(runtime.state())).not.toContain("private prompt")
})
