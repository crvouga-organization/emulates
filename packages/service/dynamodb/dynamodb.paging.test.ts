import { describe, expect, test } from "bun:test"
import { fcParameters } from "@crvouga/emulates-testing"
import fc from "fast-check"
import { type AttributeValue, DynamoAPI } from "./src/index.js"

const params = fcParameters(process.env)

type Item = Record<string, AttributeValue>
type Page = { Items: Item[]; Count: number; LastEvaluatedKey?: Item }

const open = () => {
  const api = new DynamoAPI({
    tables: [
      {
        name: "events",
        keySchema: [
          { AttributeName: "pk", KeyType: "HASH" },
          { AttributeName: "at", KeyType: "RANGE" },
        ],
        globalSecondaryIndexes: [
          {
            IndexName: "by-label",
            KeySchema: [
              { AttributeName: "group", KeyType: "HASH" },
              { AttributeName: "label", KeyType: "RANGE" },
            ],
          },
        ],
      },
    ],
  })
  return async <T = Page>(operation: string, input: Record<string, unknown>): Promise<T> => {
    const reply = await api.fetch(
      new Request("http://dynamodb.mock/", {
        method: "POST",
        headers: { "x-amz-target": `DynamoDB_20120810.${operation}` },
        body: JSON.stringify({ TableName: "events", ...input }),
      }),
    )
    const body = (await reply.json()) as T & { message?: string }
    if (reply.status !== 200) throw new Error(body.message)
    return body
  }
}

const event = (pk: string, at: string, label = "x"): Item => ({
  pk: { S: pk },
  at: { N: at },
  group: { S: "g" },
  label: { S: label },
})
const keyOf = ({ pk, at }: Item) => ({ pk, at }) as Item
const ats = (page: Page) => page.Items.map((item) => item.at?.N)

const inPartition = {
  KeyConditionExpression: "pk = :pk",
  ExpressionAttributeValues: { ":pk": { S: "a" } },
}
const inIndex = {
  IndexName: "by-label",
  KeyConditionExpression: "#group = :group",
  ExpressionAttributeNames: { "#group": "group" },
  ExpressionAttributeValues: { ":group": { S: "g" } },
}

describe("DynamoDB paging", () => {
  test("goes on behind the last key, though its item was deleted since", async () => {
    for (const [operation, input] of [
      ["Query", inPartition],
      ["Query", inIndex],
      ["Scan", {}],
    ] as const) {
      const call = open()
      for (const at of ["1", "2", "3", "4", "5"]) await call("PutItem", { Item: event("a", at) })
      const first = await call(operation, { ...input, Limit: 2 })
      expect(ats(first)).toEqual(["1", "2"])
      await call("DeleteItem", { Key: { pk: { S: "a" }, at: { N: "2" } } })
      const second = await call(operation, {
        ...input,
        Limit: 2,
        ExclusiveStartKey: first.LastEvaluatedKey,
      })
      expect(ats(second)).toEqual(["3", "4"])
    }
  })

  test("goes backwards the same way", async () => {
    const call = open()
    for (const at of ["1", "2", "3", "4", "5"]) await call("PutItem", { Item: event("a", at) })
    const read = { ...inPartition, ScanIndexForward: false, Limit: 2 }
    const first = await call("Query", read)
    expect(ats(first)).toEqual(["5", "4"])
    await call("DeleteItem", { Key: { pk: { S: "a" }, at: { N: "4" } } })
    const second = await call("Query", { ...read, ExclusiveStartKey: first.LastEvaluatedKey })
    expect(ats(second)).toEqual(["3", "2"])
  })

  test("tells keys apart to the last digit", async () => {
    const call = open()
    // As JavaScript numbers these are all the same.
    const times = ["1790000000000000001", "1790000000000000002", "1790000000000000003"]
    for (const at of [...times].reverse()) await call("PutItem", { Item: event("a", at) })
    const seen: unknown[] = []
    let start: Item | undefined
    do {
      const page: Page = await call("Query", {
        ...inPartition,
        Limit: 1,
        ...(start ? { ExclusiveStartKey: start } : {}),
      })
      seen.push(...ats(page))
      start = page.LastEvaluatedKey
    } while (start)
    expect(seen).toEqual(times)
    const exact = await call("Query", {
      KeyConditionExpression: "pk = :pk AND at = :at",
      ExpressionAttributeValues: { ":pk": { S: "a" }, ":at": { N: "1790000000000000002" } },
    })
    expect(ats(exact)).toEqual(["1790000000000000002"])
  })

  test("a start key says where an index goes on; an incomplete one is refused", async () => {
    const call = open()
    await call("PutItem", { Item: event("a", "1", "one") })
    await call("PutItem", { Item: event("a", "2", "two") })
    const from = (key: Item) => call("Query", { ...inIndex, ExclusiveStartKey: key })
    expect(ats(await from({ ...event("z", "9", "o") }))).toEqual(["1", "2"])
    expect(ats(await from({ ...event("z", "9", "one") }))).toEqual(["2"])
    await expect(from({ pk: { S: "gone" }, at: { N: "1" } })).rejects.toThrow(
      "The provided starting key is invalid",
    )
  })

  test("every page holds the next items in order, whatever is written in between", async () => {
    const at = fc.oneof(
      fc.integer({ min: 0, max: 5 }).map((last) => `179000000000000000${last}`),
      fc.integer({ min: -3, max: 3 }).map(String),
      fc.constantFrom("0.1", "0.25", "-1.5"),
    )
    const label = fc.string({ unit: fc.constantFrom("a", "b", "é", "\uffff", "😀"), maxLength: 2 })
    const item = fc
      .record({ pk: fc.constantFrom("a", "b"), at, label })
      .map((made) => event(made.pk, made.at, made.label))
    const text = new TextEncoder()
    const byText = (left?: AttributeValue, right?: AttributeValue) =>
      Buffer.compare(text.encode(left?.S), text.encode(right?.S))
    const byNumber = (left?: AttributeValue, right?: AttributeValue) => {
      const scaled = [left?.N, right?.N].map((each) => {
        const [whole = "", fraction = ""] = (each ?? "").replace("-", "").split(".")
        const size = BigInt(whole + fraction.padEnd(2, "0"))
        return each?.startsWith("-") ? -size : size
      }) as [bigint, bigint]
      return scaled[0] < scaled[1] ? -1 : scaled[0] > scaled[1] ? 1 : 0
    }
    const byKey = (left: Item, right: Item) =>
      byText(left.pk, right.pk) || byNumber(left.at, right.at)

    await fc.assert(
      fc.asyncProperty(
        fc.array(item, { maxLength: 12 }),
        fc.array(
          fc.record({
            limit: fc.integer({ min: 1, max: 4 }),
            added: fc.array(item, { maxLength: 2 }),
            removed: fc.array(fc.nat(20), { maxLength: 2 }),
            removeLast: fc.boolean(),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        fc.constantFrom("partition", "index", "scan"),
        fc.boolean(),
        async (initial, steps, scope, backwards) => {
          const call = open()
          const live = new Map<string, Item>()
          const put = async (each: Item) => {
            live.set(`${each.pk?.S} ${each.at?.N}`, each)
            await call("PutItem", { Item: each })
          }
          const drop = async (each: Item) => {
            live.delete(`${each.pk?.S} ${each.at?.N}`)
            await call("DeleteItem", { Key: keyOf(each) })
          }
          for (const each of initial) await put(each)

          const back = backwards && scope !== "scan"
          const order = (left: Item, right: Item) =>
            (back ? -1 : 1) *
            ((scope === "index" ? byText(left.label, right.label) : 0) || byKey(left, right))
          let start: Item | undefined
          for (const { limit, added, removed, removeLast } of steps) {
            const ahead = [...live.values()]
              .filter((each) => scope !== "partition" || each.pk?.S === "a")
              .filter((each) => !start || order(each, start) > 0)
              .sort(order)
            const page = await call(scope === "scan" ? "Scan" : "Query", {
              ...(scope === "partition" ? inPartition : scope === "index" ? inIndex : {}),
              ...(back ? { ScanIndexForward: false } : {}),
              ...(start ? { ExclusiveStartKey: start } : {}),
              Limit: limit,
            })
            expect(page.Items).toEqual(ahead.slice(0, limit))
            expect(page.LastEvaluatedKey !== undefined).toBe(ahead.length > limit)
            start = page.LastEvaluatedKey
            if (!start) break
            for (const place of removed) {
              const gone = [...live.values()][place]
              if (gone) await drop(gone)
            }
            if (removeLast) await drop(page.Items.at(-1) as Item)
            for (const each of added) await put(each)
          }
        },
      ),
      params,
    )
  })
})

describe("DynamoDB projections", () => {
  const stored: Item = {
    ...event("a", "1"),
    profile: { M: { name: { S: "Ann" }, address: { M: { city: { S: "Oslo" } } } } },
    tags: { L: [{ S: "x" }, { S: "y" }, { S: "z" }] },
  }
  const read = async (ProjectionExpression: string, ExpressionAttributeNames = {}) => {
    const call = open()
    await call("PutItem", { Item: stored })
    const input = { ProjectionExpression, ExpressionAttributeNames }
    const { Item: got } = await call<{ Item: Item }>("GetItem", { Key: keyOf(stored), ...input })
    const { Items } = await call("Scan", input)
    expect(Items).toEqual([got])
    return got
  }

  test("keep what they name where it was", async () => {
    expect(await read("pk, missing")).toEqual({ pk: { S: "a" } })
    expect(await read("profile.address.city, tags[2], tags[0]")).toEqual({
      profile: { M: { address: { M: { city: { S: "Oslo" } } } } },
      tags: { L: [{ S: "x" }, { S: "z" }] },
    })
    expect(await read("#p.#n", { "#p": "profile", "#n": "name" })).toEqual({
      profile: { M: { name: { S: "Ann" } } },
    })
    expect(await read("tags[7], profile.phone")).toEqual({})
  })

  test("refuse what they cannot mean", async () => {
    await expect(read("")).rejects.toThrow(
      "Invalid ProjectionExpression: The expression can not be empty;",
    )
    await expect(read("#nope")).rejects.toThrow(
      "Invalid ProjectionExpression: An expression attribute name used in the document path is not defined; attribute name: #nope",
    )
    await expect(read("pk,")).rejects.toThrow("Invalid ProjectionExpression: Syntax error")
  })
})

describe("DynamoDB arithmetic", () => {
  test("counts in decimals, to the last digit", async () => {
    const call = open()
    const Key = keyOf(event("a", "1"))
    const update = async (UpdateExpression: string, values: Record<string, string>) =>
      (
        await call<{ Attributes: Item }>("UpdateItem", {
          Key,
          UpdateExpression,
          ExpressionAttributeValues: Object.fromEntries(
            Object.entries(values).map(([name, N]) => [name, { N }]),
          ),
          ReturnValues: "ALL_NEW",
        })
      ).Attributes
    await update("SET price = :a, big = :b", { ":a": "0.1", ":b": "9007199254740993" })
    expect(
      await update("SET price = price + :a, big = big - :b", { ":a": "0.2", ":b": "1" }),
    ).toEqual({
      ...Key,
      price: { N: "0.3" },
      big: { N: "9007199254740992" },
    })
    expect(
      await update("ADD price :a, big :b", { ":a": "-0.3", ":b": "10000000000000001" }),
    ).toEqual({
      ...Key,
      price: { N: "0" },
      big: { N: "19007199254740993" },
    })
  })

  test("a key is the same key however its number is written", async () => {
    const call = open()
    await call("PutItem", { Item: event("a", "1.0", "first") })
    await call("PutItem", { Item: event("a", "1", "second") })
    const { Item: got } = await call<{ Item: Item }>("GetItem", {
      Key: { pk: { S: "a" }, at: { N: "1e0" } },
    })
    expect(got.label).toEqual({ S: "second" })
    expect((await call("Scan", {})).Count).toBe(1)
    await expect(call("PutItem", { Item: event("a", "one") })).rejects.toThrow(
      "cannot be converted to a numeric value",
    )
  })
})
