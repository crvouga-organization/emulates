import { expect, test } from "bun:test"
import { createRedis, manualClock } from "../src/index.ts"

const tick = () => new Promise<void>((resolve) => setImmediate(resolve))

test("idle consumers time out across restore without advancing TTLs or stealing work", async () => {
  const redis = createRedis({ clock: manualClock() })
  const worker = redis.client()
  const producer = redis.client()
  try {
    await producer.call("SET", "sentinel", "ok", "PX", 10)
    const point = redis.snapshot()
    await producer.call("DEL", "sentinel")
    const list = worker.call("BRPOP", "jobs", 30)
    const marker = redis.client().call("BZPOPMIN", "markers", 30)
    await tick()
    expect(redis.waiterCount()).toBe(2)
    expect(() => redis.restore(point)).toThrow()
    await expect(redis.restoreWhenIdle({})).rejects.toThrow()
    expect(redis.waiterCount()).toBe(2)
    const restoring = redis.restoreWhenIdle(point)
    await expect(producer.call("LPUSH", "jobs", "stale")).rejects.toThrow("BUSY")
    await restoring
    expect(await Promise.all([list, marker])).toEqual([null, null])
    expect(redis.waiterCount()).toBe(0)
    expect(redis.activeCommands()).toBe(0)
    expect(await producer.call("PTTL", "sentinel")).toBe(10)
    const next = worker.call("BRPOP", "jobs", 30)
    await producer.call("LPUSH", "jobs", "fresh")
    expect(await next).toEqual(["jobs", "fresh"])
    expect(await producer.call("LLEN", "jobs")).toBe(0)
  } finally {
    redis.close()
  }
})

test("restore refuses active commands, jobs and blocking moves without cancelling them", async () => {
  const redis = createRedis({ clock: manualClock() })
  const client = redis.client()
  try {
    const point = redis.snapshot()
    const write = client.call("LPUSH", "queue:active", "job")
    await expect(redis.restoreWhenIdle(point)).rejects.toThrow()
    await write
    await expect(redis.restoreWhenIdle(point)).rejects.toThrow()
    await client.call("DEL", "queue:active")
    const move = client.call("BRPOPLPUSH", "source", "dest", 30)
    await tick()
    await expect(redis.restoreWhenIdle(point)).rejects.toThrow()
    expect(redis.waiterCount()).toBe(1)
    await redis.client().call("LPUSH", "source", "job")
    expect(await move).toBe("job")
    const pop = client.call("BLPOP", "queue", 1)
    const stream = redis.client().call("XREAD", "BLOCK", 1000, "STREAMS", "events", "$")
    await tick()
    await expect(redis.restoreWhenIdle(point)).rejects.toThrow()
    expect(redis.waiterCount()).toBe(2)
    redis.advance(1001)
    expect(await Promise.all([pop, stream])).toEqual([null, null])
  } finally {
    redis.close()
  }
})
