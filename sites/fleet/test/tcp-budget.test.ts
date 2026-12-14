import { expect, test } from "bun:test"
import { admitTcp, reserve, shardFor } from "../src/tcp-budget.js"

test("negative admission caching never crosses shards, and lease errors fail closed", async () => {
  let calls = 0
  const objects = {
    getByName: (name: string) => ({
      fetch: async () => {
        calls++
        if (name === "tcp-f") throw Error("unavailable")
        return name === "tcp-a"
          ? new Response(null, {
              status: 429,
              headers: { "closed-until": String(Date.now() + 60_000) },
            })
          : new Response(null, { status: 204 })
      },
    }),
  }
  expect(shardFor("a".repeat(64))).toBe("tcp-a")
  expect((await admitTcp(objects, "tcp-a"))?.status).toBe(429)
  expect((await admitTcp(objects, "tcp-a"))?.status).toBe(429)
  expect(calls).toBe(1)
  expect((await admitTcp(objects, "tcp-b")).status).toBe(204)
  expect(await reserve(objects, "tcp-a", 5)).toBe(0)
  expect(await reserve(objects, "tcp-f", 15)).toBe(0)
  const before = Date.now()
  expect(await reserve(objects, "tcp-c", 5)).toBeGreaterThanOrEqual(before + 5000)
})
