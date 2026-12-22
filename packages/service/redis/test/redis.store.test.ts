import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { createRedis, encodeReply, manualClock, type Redis } from "../src/index.ts"
import { shownReply } from "./transcript.ts"

/** Numbers that look random and are the same in every run. */
const generator = (seed: number) => {
  let state = seed
  const below = (limit: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return Math.floor((state / 2 ** 32) * limit)
  }
  return { below, one: <T>(items: readonly T[]) => items[below(items.length)] as T }
}
type Generator = ReturnType<typeof generator>

const setup = () => {
  const redis = createRedis({ clock: manualClock(1_700_000_000_000), seed: 1 })
  const client = redis.client()
  const ask = async (line: string) => {
    const [name = "", ...args] = line.split(" ")
    return shownReply(encodeReply(await client.raw(name, ...args)))
  }
  return { redis, client, ask }
}

/** A write to one of a few keys of every type. */
const write = ({ below, one }: Generator): string => {
  const key = () => below(2)
  const name = () => `m${below(8)}`
  const id = () => `${below(30)}-${below(2)}`
  return one([
    () => `SET k${key()} ${below(100)}`,
    () => `APPEND k${key()} ${below(100)}`,
    () => `SETRANGE k${key()} ${below(9)} ${below(100)}`,
    () => `SETBIT bits ${below(80)} ${below(2)}`,
    () => `INCRBY n ${below(100)}`,
    () => `PFADD hll ${name()} ${below(50)}`,
    () => `PFMERGE merged hll merged`,
    () => `RPUSH l${key()} ${name()} ${name()}`,
    () => `LPOP l${key()}`,
    () => `LSET l${key()} 0 ${name()}`,
    () => `LINSERT l${key()} BEFORE ${name()} ${name()}`,
    () => `LREM l${key()} 1 ${name()}`,
    () => `LTRIM l${key()} 0 5`,
    () => `RPOPLPUSH l${key()} l${key()}`,
    () => `SADD s${key()} ${name()} ${name()}`,
    () => `SREM s${key()} ${name()}`,
    () => `SMOVE s0 s1 ${name()}`,
    () => `HSET h${key()} ${name()} ${below(100)}`,
    () => `HDEL h${key()} ${name()}`,
    () => `HINCRBY h${key()} ${name()} 1`,
    () => `HPEXPIRE h${key()} ${1 + below(9000)} FIELDS 1 ${name()}`,
    () => `ZADD z${key()} ${below(5)} ${name()} ${below(5)} ${name()}`,
    () => `ZINCRBY z${key()} ${below(5)} ${name()}`,
    () => `ZREM z${key()} ${name()}`,
    () => `ZPOPMIN z${key()}`,
    () => `ZREMRANGEBYSCORE z${key()} 4 5`,
    () => `XADD x * f ${name()}`,
    () => `XDEL x ${id()}`,
    () => `XTRIM x MAXLEN 12`,
    () => `XGROUP CREATE x g 0 MKSTREAM`,
    () => `XREADGROUP GROUP g c${key()} COUNT 2 STREAMS x >`,
    () => `XAUTOCLAIM x g c${key()} 0 0 COUNT 1`,
    () => `XACK x g ${id()}`,
    () => `EXPIRE ${one(["k0", "l0", "s0", "h0", "z0", "x"])} ${1 + below(20)}`,
    () => `RENAME ${one(["k0 k1", "l0 l1", "z0 z1", "h1 h0"])}`,
    () => `COPY ${one(["s0 s1", "z1 z0", "h0 h1", "l1 l0"])} REPLACE`,
    () => `DEL ${one(["k0", "l1", "s0", "h1", "z0", "x", "hll"])}`,
  ])()
}

const READS = [
  "PFCOUNT hll",
  "PFCOUNT merged",
  "BITCOUNT bits",
  "LRANGE l0 0 -1",
  "ZRANGE z0 0 -1 WITHSCORES",
  "ZREVRANK z1 m3",
  "ZCOUNT z1 1 3",
  "HGETALL h0",
  "SMEMBERS s1",
  "XRANGE x - +",
  "XPENDING x g",
  "XPENDING x g - + 20",
  "XINFO STREAM x",
  "DBSIZE",
  "SCAN 0 COUNT 100",
]

describe("snapshots", () => {
  /** All there is to see: the archive, and what commands say, which may answer from a cache. */
  const observe = async (redis: Redis, ask: (line: string) => Promise<string>) => {
    const archive = JSON.stringify(redis.exportSnapshot(redis.snapshot()))
    const replies: string[] = []
    for (const line of READS) replies.push(await ask(line))
    return { archive, replies }
  }

  test("keep their state whatever is written before and after they are restored", async () => {
    for (let seed = 1; seed <= 12; seed++) {
      const random = generator(seed)
      const { redis, ask } = setup()
      const points: Array<{ point: object; seen: Awaited<ReturnType<typeof observe>> }> = []
      for (let i = 0; i < 400; i++) {
        await ask(write(random))
        if (random.below(20) === 0) redis.advance(random.below(4000))
        if (i % 25 === 0) points.push({ point: redis.snapshot(), seen: await observe(redis, ask) })
      }
      for (let i = 0; i < 40; i++) {
        const { point, seen } = random.one(points)
        redis.restore(point)
        expect(await observe(redis, ask)).toEqual(seen)
        for (let j = random.below(30); j > 0; j--) await ask(write(random))
      }
      redis.close()
    }
  })

  test("survive being written out and read back in another process", async () => {
    const random = generator(99)
    const { redis, ask } = setup()
    for (let i = 0; i < 400; i++) await ask(write(random))
    const archive = JSON.parse(JSON.stringify(redis.exportSnapshot(redis.snapshot())))
    const seen = await observe(redis, ask)
    const other = setup()
    other.redis.restore(other.redis.importSnapshot(archive))
    expect(await observe(other.redis, other.ask)).toEqual(seen)
  })

  test("an archive of an earlier version is read", async () => {
    const redis = createRedis({ databases: 2, clock: manualClock() })
    const archive = readFileSync(new URL("fixtures/archive-v1.txt", import.meta.url), "utf8")
    redis.restore(redis.importSnapshot(JSON.parse(archive)))
    const client = redis.client()
    const replies: unknown[] = []
    for (const line of [
      "GET text",
      "TTL text",
      "GET bin",
      "OBJECT IDLETIME bin",
      "LRANGE list 0 -1",
      "SMEMBERS set",
      "HPTTL hash FIELDS 2 f g",
      "ZRANGE zset 0 -1",
      "PFCOUNT hll",
      "XRANGE stream - +",
      "XPENDING stream group",
      "XREADGROUP GROUP group one STREAMS stream >",
      "XADD unused 0-1 f v",
      "SELECT 1",
      "GET other",
    ]) {
      const [name = "", ...args] = line.split(" ")
      replies.push(await client.call(name, ...args))
    }
    const second = ["2-0", ["f", "w"]]
    expect(replies).toEqual([
      "hello",
      100,
      "é",
      0,
      ["a", "b", "c"],
      ["x", "y"],
      [-1, 5000],
      ["a", "aa", "b"],
      3,
      [["1-1", ["f", "v"]], second],
      [1, "1-1", "1-1", [["one", "1"]]],
      [["stream", [second]]],
      "0-1",
      "OK",
      "1",
    ])
  })
})

test("a sorted set answers like a list sorted after every change", async () => {
  const random = generator(7)
  const { below } = random
  const { client } = setup()
  let model = new Map<string, number>()
  const inOrder = () =>
    [...model].sort(([a, x], [b, y]) => x - y || (a < b ? -1 : a > b ? 1 : 0)).map(([name]) => name)
  const drop = (names: string[]) => {
    for (const name of names) model.delete(name)
  }
  for (let i = 0; i < 6000; i++) {
    const name = `m${below(60)}`
    const [low, high] = [below(12), below(12)]
    const between = () =>
      inOrder().filter((member) => {
        const score = model.get(member) ?? Number.NaN
        return score >= low && score <= high
      })
    const change = below(9)
    if (change < 4) {
      await client.call("ZADD", "z", low, name)
      model.set(name, low)
    } else if (change === 4) {
      await client.call("ZINCRBY", "z", high, name)
      model.set(name, (model.get(name) ?? 0) + high)
    } else if (change === 5) {
      await client.call("ZREM", "z", name)
      model.delete(name)
    } else if (change === 6) {
      await client.call("ZPOPMAX", "z")
      drop(inOrder().slice(-1))
    } else if (change === 7 && below(20) === 0) {
      await client.call("ZREMRANGEBYSCORE", "z", low, high)
      drop(between())
    } else if (change === 8 && below(20) === 0) {
      await client.call("ZREMRANGEBYRANK", "z", low, high)
      drop(inOrder().slice(low, high + 1))
    }
    if (below(400) === 0) {
      await client.call("DEL", "z")
      model = new Map()
    }
    const names = inOrder()
    const rank = names.indexOf(name)
    expect([
      await client.call("ZRANGE", "z", low, high),
      await client.call("ZREVRANGE", "z", low, high),
      await client.call("ZRANK", "z", name),
      await client.call("ZCOUNT", "z", low, high),
      await client.call("ZRANGEBYSCORE", "z", low, high, "LIMIT", 1, 3),
      await client.call("ZCARD", "z"),
    ]).toEqual([
      names.slice(low, high + 1),
      [...names].reverse().slice(low, high + 1),
      rank < 0 ? null : rank,
      between().length,
      between().slice(1, 4),
      names.length,
    ])
  }
})

describe("scans", () => {
  const names = Array.from({ length: 700 }, (_, i) => `name:${i}`)
  const scans = [
    { fill: (name: string) => ["SET", name, "v"], scan: ["SCAN"], remove: ["DEL"], step: 1 },
    {
      fill: (name: string) => ["HSET", "h", name, "v"],
      scan: ["HSCAN", "h"],
      remove: ["HDEL", "h"],
      step: 2,
    },
    {
      fill: (name: string) => ["SADD", "s", name],
      scan: ["SSCAN", "s"],
      remove: ["SREM", "s"],
      step: 1,
    },
    {
      fill: (name: string) => ["ZADD", "z", "1", name],
      scan: ["ZSCAN", "z"],
      remove: ["ZREM", "z"],
      step: 2,
    },
  ]
  for (const { fill, scan, remove, step } of scans)
    test(`${scan[0]} skips nothing while what it returned is deleted`, async () => {
      const { client } = setup()
      const call = ([name = "", ...args]: string[]) => client.call(name, ...args)
      for (const name of names) await call(fill(name))
      const seen = new Set<string>()
      let cursor = "0"
      let calls = 0
      do {
        const [next, found] = (await call([...scan, cursor, "COUNT", "20"])) as [string, string[]]
        cursor = next
        calls++
        const page = found.filter((_, i) => i % step === 0)
        for (const name of page) seen.add(name)
        if (page.length > 0) await call([...remove, ...page])
      } while (cursor !== "0")
      expect([...seen].sort()).toEqual([...names].sort())
      expect(calls).toBeLessThan(names.length / 4)
    })
})
