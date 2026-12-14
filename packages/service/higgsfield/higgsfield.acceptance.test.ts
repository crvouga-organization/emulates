import { expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

test("idempotent retry after response loss, terminal states, authorization and failed polls", async () => {
  let now = 0
  const rt = createRuntime({
    clock: { now: () => now },
    fixture: {
      keys: ["a", "b"],
      dropFirst: true,
      states: ["completed", "failed", "nsfw", "canceled"],
      faults: { submit: [401, 403, 404, 423, 429], poll: [500], asset: [503] },
    },
  })
  const submit = (key: string) =>
    rt.fetch(
      new Request("https://api.higgsfield.ai/higgsfield-ai/soul/v2/standard", {
        method: "POST",
        headers: {
          authorization: "Key a",
          "idempotency-key": key,
          "content-type": "application/json",
        },
        body: JSON.stringify({ prompt: "private prompt", batch_size: 1 }),
      }),
    )
  const poll = (url: string, key = "a") =>
    rt.fetch(new Request(url, { headers: { authorization: `Key ${key}` } }))
  for (const status of [401, 403, 404, 423, 429]) expect((await submit("one")).status).toBe(status)
  expect(rt.instance().jobs.count()).toBe(0)
  await expect(submit("one")).rejects.toThrow("dropped")
  for (const [key, state] of [
    ["one", "completed"],
    ["two", "failed"],
    ["three", "nsfw"],
    ["four", "canceled"],
  ] as const) {
    const job = await (await submit(key)).json()
    expect(job.status_url).toBe(`https://api.higgsfield.ai/requests/${job.request_id}/status`)
    expect((await (await submit(key)).json()).request_id).toBe(job.request_id)
    expect((await poll(job.status_url, "b")).status).toBe(404)
    if (key === "one") expect((await poll(job.status_url)).status).toBe(500)
    expect((await (await poll(job.status_url)).json()).status).toBe("queued")
    now += 101
    const done = await (await poll(job.status_url)).json()
    expect(done.status).toBe(state)
    if (state === "completed") {
      const url = done.images[0].url
      expect((await rt.fetch(new Request(url))).status).toBe(503)
      expect((await rt.fetch(new Request(url))).headers.get("content-type")).toBe("image/png")
    } else expect(done.images).toBeUndefined()
  }
  expect(rt.instance().jobs.count()).toBe(4)
  expect(JSON.stringify(rt.state())).not.toContain("private prompt")
  await rt.reset()
  expect(rt.instance().jobs.count()).toBe(0)
})
