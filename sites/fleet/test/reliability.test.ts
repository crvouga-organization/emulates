import { expect, test } from "bun:test"
import { readBounded } from "../src/body.js"
import { ready } from "./readiness.js"
import { api } from "./smoke.js"

test("stalled and oversized streams are cancelled without waiting for the producer", async () => {
  for (const n of [0, 3]) {
    let cancelled = false
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        if (n) controller.enqueue(new Uint8Array(n))
      },
      cancel() {
        cancelled = true
        return new Promise<void>(() => {})
      },
    })
    expect(await readBounded(stream, 2, 30)).toBe(n ? "oversize" : "timeout")
    expect(cancelled).toBe(true)
  }
  const result = await readBounded(new Blob(["ok"]).stream(), 2, 1000)
  expect(result).toBeInstanceOf(Blob)
})

test("rollout waits through transient errors and stale revisions using only health GETs", async () => {
  const respond = (revision: string) =>
    Response.json({ ok: true }, { headers: { "x-mockingbird-revision": revision } })
  const replies = [undefined, new Response(null, { status: 503 }), respond("old"), respond("new")]
  const delays: number[] = []
  const requests: unknown[] = []
  expect(
    await ready(
      async (url, init) => {
        requests.push([url, init?.method ?? "GET"])
        const next = replies.shift()
        if (!next) throw Error("network")
        return next
      },
      "new",
      async (ms) => {
        delays.push(ms)
      },
    ),
  ).toBe(true)
  expect(requests).toEqual(Array(4).fill([`${api}/healthz`, "GET"]))
  expect(delays).toEqual([1000, 2000, 4000])
})

test("rollout fails closed on missing revisions and stops immediately on throttling", async () => {
  for (const status of [200, 429]) {
    let requests = 0
    expect(
      await ready(
        async () => {
          requests++
          return Response.json({ ok: true }, { status })
        },
        "new",
        async () => {},
      ),
    ).toBe(false)
    expect(requests).toBe(status === 429 ? 1 : 7)
  }
})
