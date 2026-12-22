/** Which shard a record goes to, and what a consumer that reads every shard gets to see. */
import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { fcParameters } from "@crvouga/emulates-testing"
import fc from "fast-check"
import { KinesisAPI } from "./src/index.js"

const params = fcParameters(process.env)
const StreamName = "orders"
const LARGEST = 2n ** 128n - 1n

type Shard = {
  ShardId: string
  ParentShardId?: string
  AdjacentParentShardId?: string
  HashKeyRange: { StartingHashKey: string; EndingHashKey: string }
  SequenceNumberRange: { StartingSequenceNumber: string; EndingSequenceNumber?: string }
}
type Page = {
  Records: { Data: string; PartitionKey: string; SequenceNumber: string }[]
  NextShardIterator: string | null
  MillisBehindLatest: number
}

const open = () => {
  const clock = { now: 1_700_000_000_000 }
  const api = new KinesisAPI({ now: () => clock.now })
  const refused = async (operation: string, input: object) => {
    const response = await api.fetch(
      new Request("http://mock/", {
        method: "POST",
        headers: { "x-amz-target": `Kinesis_20131202.${operation}` },
        body: JSON.stringify({ StreamName, ...input }),
      }),
    )
    const body = (await response.json()) as Record<string, unknown>
    return { error: response.status === 200 ? undefined : body.__type, body }
  }
  const ask = async <T>(operation: string, input: object = {}) => {
    const { error, body } = await refused(operation, input)
    if (error) throw new Error(`${operation}: ${error} ${body.message}`)
    return body as T
  }
  const shards = async () => (await ask<{ Shards: Shard[] }>("ListShards")).Shards
  const put = (PartitionKey: string, more: object = {}) =>
    ask<{ ShardId: string; SequenceNumber: string }>("PutRecord", {
      PartitionKey,
      Data: btoa(PartitionKey),
      ...more,
    })
  const iterator = async (ShardId: string, ShardIteratorType = "TRIM_HORIZON", more = {}) =>
    (
      await ask<{ ShardIterator: string }>("GetShardIterator", {
        ShardId,
        ShardIteratorType,
        ...more,
      })
    ).ShardIterator
  /** Read a shard until it is closed or has nothing more. */
  const readAll = async (from: string, Limit?: number) => {
    const numbers: number[] = []
    let next: string | null = from
    for (;;) {
      const page: Page = await ask<Page>("GetRecords", { ShardIterator: next, Limit })
      numbers.push(...page.Records.map(({ SequenceNumber }) => Number(SequenceNumber)))
      next = page.NextShardIterator
      if (next === null || page.MillisBehindLatest === 0) return { numbers, next }
    }
  }
  return { api, clock, ask, refused, shards, put, iterator, readAll }
}

const holds = ({ HashKeyRange }: Shard, hash: bigint) =>
  BigInt(HashKeyRange.StartingHashKey) <= hash && hash <= BigInt(HashKeyRange.EndingHashKey)
const isOpen = (shard: Shard) => shard.SequenceNumberRange.EndingSequenceNumber === undefined

describe("shards", () => {
  test("a record is in the shard its key hashes into, and in no other", async () => {
    const { ask, iterator, put, readAll, shards } = open()
    await ask("CreateStream", { ShardCount: 3 })
    const placed = new Map<string, number[]>((await shards()).map(({ ShardId }) => [ShardId, []]))
    for (let at = 0; at < 40; at++) {
      const { ShardId, SequenceNumber } = await put(`order-${at}`)
      const hash = BigInt(`0x${createHash("md5").update(`order-${at}`).digest("hex")}`)
      expect((await shards()).find((shard) => holds(shard, hash))?.ShardId).toBe(ShardId)
      placed.get(ShardId)?.push(Number(SequenceNumber))
    }
    for (const [ShardId, numbers] of placed) {
      expect(numbers.length).toBeGreaterThan(0)
      expect((await readAll(await iterator(ShardId), 4)).numbers).toEqual(numbers)
    }
  })

  test("an explicit hash key decides over the partition key", async () => {
    const { ask, put, refused, shards } = open()
    await ask("CreateStream", { ShardCount: 7 })
    for (const { ShardId, HashKeyRange } of await shards())
      for (const ExplicitHashKey of Object.values(HashKeyRange))
        expect((await put("same", { ExplicitHashKey })).ShardId).toBe(ShardId)
    for (const ExplicitHashKey of [String(LARGEST + 1n), "-1", "01", "1.5", "x"]) {
      const input = { PartitionKey: "same", Data: "YQ==", ExplicitHashKey }
      expect((await refused("PutRecord", input)).error).toBe("InvalidArgumentException")
    }
  })

  test("a consumer that follows every shard reads every record once, across resharding", async () => {
    const step = fc.oneof(
      { weight: 6, arbitrary: fc.record({ put: fc.string({ minLength: 1, maxLength: 3 }) }) },
      { weight: 1, arbitrary: fc.record({ reshard: fc.integer({ min: 1, max: 5 }) }) },
      { weight: 2, arbitrary: fc.record({ read: fc.integer({ min: 1, max: 4 }) }) },
    )
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }),
        fc.array(step, { maxLength: 40 }),
        async (ShardCount, steps) => {
          const { ask, iterator, put, readAll, shards } = open()
          await ask("CreateStream", { ShardCount })
          /** Where the consumer is in each shard it has found; null at the end of a closed one. */
          const places = new Map<string, string | null>()
          const seen: number[] = []
          let sent = 0
          const read = async (limit: number) => {
            for (const { ShardId } of await shards()) {
              const from = places.has(ShardId) ? places.get(ShardId) : await iterator(ShardId)
              if (!from) continue
              const { numbers, next } = await readAll(from, limit)
              expect(numbers).toEqual([...numbers].sort((a, b) => a - b))
              seen.push(...numbers)
              places.set(ShardId, next)
            }
          }
          for (const each of steps) {
            if ("put" in each) expect((await put(each.put)).SequenceNumber).toBe(String(++sent))
            else if ("read" in each) await read(each.read)
            else {
              const before = await shards()
              await ask("UpdateShardCount", { TargetShardCount: each.reshard })
              const [all, now] = [await shards(), (await shards()).filter(isOpen)]
              expect(now).toHaveLength(each.reshard)
              expect(all).toHaveLength(before.length + each.reshard)
              // The new shards cover every hash key once, and name the shards they came from.
              let next = 0n
              for (const shard of now) {
                expect(BigInt(shard.HashKeyRange.StartingHashKey)).toBe(next)
                next = BigInt(shard.HashKeyRange.EndingHashKey) + 1n
                const { StartingHashKey } = shard.HashKeyRange
                const parent = before.find(
                  (old) => isOpen(old) && holds(old, BigInt(StartingHashKey)),
                )
                expect(shard.ParentShardId).toBe(parent?.ShardId as string)
              }
              expect(next).toBe(LARGEST + 1n)
            }
          }
          await read(3)
          expect(seen.sort((a, b) => a - b)).toEqual(
            Array.from({ length: sent }, (_, index) => index + 1),
          )
        },
      ),
      params,
    )
  })
})

describe("shard iterators", () => {
  test("start where they are asked to", async () => {
    const { ask, clock, iterator, put, readAll, refused, shards } = open()
    await ask("CreateStream")
    const [shard] = await shards()
    const ShardId = shard?.ShardId as string
    for (let at = 0; at < 5; at++) {
      await put("a")
      clock.now += 1_000
    }
    const from = async (type: string, more = {}) =>
      (await readAll(await iterator(ShardId, type, more))).numbers
    expect(await from("TRIM_HORIZON")).toEqual([1, 2, 3, 4, 5])
    expect(await from("LATEST")).toEqual([])
    expect(await from("AT_SEQUENCE_NUMBER", { StartingSequenceNumber: "3" })).toEqual([3, 4, 5])
    expect(await from("AFTER_SEQUENCE_NUMBER", { StartingSequenceNumber: "3" })).toEqual([4, 5])
    expect(await from("AT_TIMESTAMP", { Timestamp: 1_700_000_001.5 })).toEqual([3, 4, 5])
    expect(await from("AT_TIMESTAMP", { Timestamp: 1_800_000_000 })).toEqual([])
    for (const [error, input] of [
      ["ValidationException", { ShardIteratorType: "LATEST" }],
      ["ResourceNotFoundException", { ShardIteratorType: "LATEST", ShardId: "shardId-9" }],
      ["InvalidArgumentException", { ShardIteratorType: "NEWEST", ShardId }],
      ["InvalidArgumentException", { ShardIteratorType: "AT_TIMESTAMP", ShardId }],
      [
        "InvalidArgumentException",
        { ShardIteratorType: "AFTER_SEQUENCE_NUMBER", ShardId, StartingSequenceNumber: "6" },
      ],
    ] as const)
      expect((await refused("GetShardIterator", input)).error).toBe(error)
  })

  test("say how far behind the reader is, and that more is waiting", async () => {
    const { ask, clock, iterator, put, shards } = open()
    await ask("CreateStream")
    const [shard] = await shards()
    for (const key of ["a", "b", "c"]) await put(key)
    clock.now += 2_000
    const first = await ask<Page>("GetRecords", {
      ShardIterator: await iterator(shard?.ShardId as string),
      Limit: 2,
    })
    expect(first.Records.map(({ PartitionKey }) => PartitionKey)).toEqual(["a", "b"])
    expect(first.MillisBehindLatest).toBe(2_000)
    const rest = await ask<Page>("GetRecords", { ShardIterator: first.NextShardIterator })
    expect(rest.Records.map(({ PartitionKey }) => PartitionKey)).toEqual(["c"])
    expect(rest.MillisBehindLatest).toBe(0)
  })

  test("end after five minutes, and with the stream they are for", async () => {
    const { api, ask, clock, iterator, put, refused, shards } = open()
    await ask("CreateStream")
    await put("a")
    const [shard] = await shards()
    const ShardIterator = await iterator(shard?.ShardId as string)
    clock.now += 300_000
    expect((await refused("GetRecords", { ShardIterator })).error).toBeUndefined()
    clock.now += 1
    expect((await refused("GetRecords", { ShardIterator })).error).toBe("ExpiredIteratorException")
    const kept = await iterator(shard?.ShardId as string)
    await api.reset()
    expect((await refused("GetRecords", { ShardIterator: kept })).error).toBe(
      "ResourceNotFoundException",
    )
    await ask("CreateStream")
    clock.now += 1
    for (const invalid of [kept, "iterator-1", btoa("{}"), "é"])
      expect((await refused("GetRecords", { ShardIterator: invalid })).error).toBe(
        "InvalidArgumentException",
      )
  })
})
