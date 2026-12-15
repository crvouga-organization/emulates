import { expect, test } from "bun:test"
import { fileURLToPath } from "node:url"
import { model } from "../bench/cost.js"

test("a local-first workload stays inside the included duration", () => {
  const light = model(1000)
  expect(light.total - model(0).total).toBeLessThan(3)
  expect(light.gbSeconds).toBeLessThan(40000)
  expect(model(10000, 11).bills.duration).toBe(12.5)
})

test("unused grants, empty opens, reads, incremental commits and cold restores", async () => {
  for (const args of [
    ["issue.ts", "1000"],
    ["storage.ts", "1000", "1000", "--regression"],
  ]) {
    const child = Bun.spawn([process.execPath, ...args], {
      cwd: fileURLToPath(new URL("../bench/", import.meta.url)),
      stdout: "inherit",
      stderr: "inherit",
    })
    const timer = setTimeout(() => child.kill(), 12000)
    try {
      expect(await child.exited).toBe(0)
    } finally {
      clearTimeout(timer)
      if (child.exitCode === null) child.kill()
    }
  }
}, 30000)

test("public dashboard shares aggregate reads and recovers after a failed refresh", async () => {
  const { default: worker } = await import("../src/index.js")
  let calls = 0
  const env = {
    BUDGET: {
      getByName() {
        return {
          async fetch() {
            if (++calls === 1) return new Response(null, { status: 503 })
            return Response.json({ percent: 50 })
          },
        }
      },
    },
  } as unknown as Parameters<typeof worker.fetch>[1]
  const read = () => worker.fetch(new Request("https://fleet.emulates.dev/v1/transparency"), env)
  expect((await read()).status).toBe(503)
  // A failure is remembered briefly, so an outage never sends every request to the object.
  const during = await Promise.all(Array.from({ length: 1000 }, read))
  expect(calls).toBe(1)
  expect(during.every((r) => r.status === 503)).toBe(true)
  const now = Date.now
  Date.now = () => now() + 11_000
  let responses: Response[]
  try {
    responses = await Promise.all(Array.from({ length: 1000 }, read))
  } finally {
    Date.now = now
  }
  expect(calls).toBe(2)
  for (const r of responses) {
    if (r.status !== 200 || ((await r.json()) as { percent: number }).percent !== 50)
      throw Error("Missing shared aggregate")
  }
})
