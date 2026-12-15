import { describe, expect, test } from "bun:test"
import { createRedis, manualClock, wallClock } from "../src/index.ts"

// Issue #1271. On a wall clock a fractional-second timeout (BullMQ v5 sends `BZPOPMIN key 0.17234`)
// put the deadline on a fractional millisecond. The timer could fire while `clock.now()` was still
// just below it, and the waiter was never re-armed, so the client blocked forever. Real Redis answers
// nil once the timeout passes, every time.

const HANG = Symbol("hang")

/** Races a reply against its own timer so a regression fails the test instead of hanging it. */
const within = <T>(promise: Promise<T>, ms: number) => {
  let timer: ReturnType<typeof setTimeout> | undefined
  const hang = new Promise<typeof HANG>((resolve) => {
    timer = setTimeout(() => resolve(HANG), ms)
  })
  return Promise.race([promise, hang]).finally(() => clearTimeout(timer))
}

const TIMEOUTS = ["0.0513", "0.01234", "0.0017", "0.0329", "0.07"]
const ITERATIONS = 20
const SLACK_MS = 1000

describe("fractional blocking timeouts on a wall clock (#1271)", () => {
  const commands: Array<[string, (key: string, timeout: string) => [string, ...string[]]]> = [
    ["BZPOPMIN", (key, timeout) => ["BZPOPMIN", key, timeout]],
    ["BZPOPMAX", (key, timeout) => ["BZPOPMAX", key, timeout]],
    ["BLPOP", (key, timeout) => ["BLPOP", key, timeout]],
    ["BRPOP", (key, timeout) => ["BRPOP", key, timeout]],
    ["BLMOVE", (key, timeout) => ["BLMOVE", key, `${key}:dest`, "LEFT", "RIGHT", timeout]],
    ["BRPOPLPUSH", (key, timeout) => ["BRPOPLPUSH", key, `${key}:dest`, timeout]],
  ]

  for (const [name, build] of commands) {
    test(`${name} with a fractional timeout returns nil every time`, async () => {
      const redis = createRedis({ clock: wallClock() })
      const client = redis.client()
      try {
        for (let i = 0; i < ITERATIONS; i++) {
          const timeout = TIMEOUTS[i % TIMEOUTS.length] ?? "0.0513"
          const started = performance.now()
          const reply = await within(client.call(...build(`q${i}`, timeout)), SLACK_MS)
          expect(reply).not.toBe(HANG)
          expect(reply).toBeNull()
          expect(performance.now() - started).toBeGreaterThanOrEqual(Number(timeout) * 1000 - 2)
        }
      } finally {
        redis.close()
      }
    })
  }

  test("XREAD BLOCK times out with nil every time", async () => {
    const redis = createRedis({ clock: wallClock() })
    const client = redis.client()
    try {
      for (let i = 0; i < ITERATIONS; i++) {
        const reply = await within(
          client.call("XREAD", "BLOCK", String(1 + (i % 7)), "STREAMS", `s${i}`, "$"),
          SLACK_MS,
        )
        expect(reply).not.toBe(HANG)
        expect(reply).toBeNull()
      }
    } finally {
      redis.close()
    }
  })

  test("a manual clock still times out only when advanced past the fractional deadline", async () => {
    const redis = createRedis({ clock: manualClock(1_700_000_000_000) })
    const client = redis.client()
    try {
      let settled = false
      const pending = client.call("BZPOPMIN", "q", "0.0513").then((reply) => {
        settled = true
        return reply
      })
      await Bun.sleep(5)
      redis.advance(51)
      await Bun.sleep(5)
      expect(settled).toBe(false)
      redis.advance(1)
      expect(await within(pending, SLACK_MS)).toBeNull()
    } finally {
      redis.close()
    }
  })
})
