import { expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

test("ordered batches, pending snapshot, delayed invalidation and isolated projects", async () => {
  let now = 0
  const rt = createRuntime({
    clock: { now: () => now },
    fixture: {
      token: "local",
      delayMs: 100,
      devices: [
        { to: "1", ticket: "DeviceNotRegistered" },
        { to: "100", receipt: "DeviceNotRegistered" },
      ],
      sendFaults: [429, 503],
    },
  })
  const post = async (body: unknown, op = "send", ns = "default", key = "local") =>
    rt.fetch(
      new Request(`http://local/--/api/v2/push/${op}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${key}`,
          "x-mockingbird-namespace": ns,
        },
        body: JSON.stringify(body),
      }),
    )
  const messages = Array.from({ length: 101 }, (_, i) => ({ to: String(i) }))
  expect((await post(messages, "send", "default", "bad")).status).toBe(401)
  for (const status of [429, 503, 400]) expect((await post(messages)).status).toBe(status)
  const tickets = [
    ...(await (await post(messages.slice(0, 100))).json()).data,
    ...(await (await post(messages.slice(100))).json()).data,
  ]
  expect(tickets).toHaveLength(101)
  expect(tickets[1].details.error).toBe("DeviceNotRegistered")
  const ids = tickets.flatMap((t) => (t.id ? [t.id] : []))
  expect(new Set(ids).size).toBe(100)
  const read = async (ns = "default") =>
    (await (await post({ ids }, "getReceipts", ns)).json()).data
  expect(await read()).toEqual({})
  const snapshot = rt.snapshot()
  await rt.reset()
  await rt.restore(snapshot)
  now = 101
  expect(await read("other")).toEqual({})
  const data = await read()
  expect(Object.keys(data)).toEqual([...ids].reverse())
  expect(data[ids[99]].details.error).toBe("DeviceNotRegistered")
  expect(data[ids[0]].status).toBe("ok")
})
