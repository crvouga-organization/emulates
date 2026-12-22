/** What a FIFO queue hands out and when, and what a receipt handle or a large attribute may be. */
import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { fcParameters } from "@crvouga/emulates-testing"
import fc from "fast-check"
import { SqsAPI } from "./src/index.js"

const params = fcParameters(process.env)
const QueueUrl = "http://mock/000000000000/events.fifo"

type Received = { Body: string; ReceiptHandle: string }

const open = (visibility = 30) => {
  const clock = { now: 1_700_000_000_000 }
  const api = new SqsAPI({
    now: () => clock.now,
    longPoll: false,
    queues: [
      {
        name: "events.fifo",
        attributes: { FifoQueue: "true", VisibilityTimeout: String(visibility) },
      },
      { name: "jobs" },
    ],
  })
  const ask = async (operation: string, input: object) => {
    const response = await api.fetch(
      new Request("http://mock/", {
        method: "POST",
        headers: { "x-amz-target": `AmazonSQS.${operation}` },
        body: JSON.stringify({ QueueUrl, ...input }),
      }),
    )
    return { status: response.status, body: (await response.json()) as Record<string, unknown> }
  }
  const receive = async (max: number) =>
    ((await ask("ReceiveMessage", { MaxNumberOfMessages: max })).body.Messages ?? []) as Received[]
  const send = (body: string, group: string) =>
    ask("SendMessage", { MessageBody: body, MessageGroupId: group, MessageDeduplicationId: body })
  return { api, clock, ask, receive, send }
}
const bodies = (messages: Received[]) => messages.map(({ Body }) => Body)

describe("a FIFO queue", () => {
  test("holds a group back while one of its messages is in flight", async () => {
    const { ask, clock, receive, send } = open()
    for (const body of ["a1", "a2", "b1", "a3"]) await send(body, body.charAt(0))
    const [a1] = await receive(1)
    expect(a1?.Body).toBe("a1")
    expect(bodies(await receive(1))).toEqual(["b1"])
    expect(await receive(10)).toEqual([])
    await ask("DeleteMessage", { ReceiptHandle: a1?.ReceiptHandle })
    expect(bodies(await receive(1))).toEqual(["a2"])
    clock.now += 31_000
    expect(bodies(await receive(10))).toEqual(["a2", "b1", "a3"])
  })

  test("delivers every group in the order it was sent, whatever is deleted, released or late", async () => {
    const step = fc.oneof(
      fc.record({ kind: fc.constant("send" as const), group: fc.constantFrom("a", "b", "c") }),
      fc.record({ kind: fc.constant("receive" as const), max: fc.integer({ min: 1, max: 6 }) }),
      fc.record({ kind: fc.constantFrom("delete" as const, "release" as const), at: fc.nat(20) }),
      fc.record({ kind: fc.constant("wait" as const), ms: fc.constantFrom(500, 4_000, 11_000) }),
    )
    await fc.assert(
      fc.asyncProperty(fc.array(step, { maxLength: 40 }), async (steps) => {
        const { ask, clock, receive, send } = open(10)
        /** What is in the queue, as it was sent. `until` is when a received one comes back. */
        let queue: { body: string; group: string; until: number; receipt?: string | undefined }[] =
          []
        let sent = 0
        for (const each of steps) {
          if (each.kind === "wait") clock.now += each.ms
          else if (each.kind === "send") {
            const body = `${each.group}${++sent}`
            await send(body, each.group)
            queue.push({ body, group: each.group, until: 0 })
          } else if (each.kind === "receive") {
            const free = queue.filter(
              ({ group }) =>
                !queue.some((other) => other.group === group && other.until > clock.now),
            )
            const got = await receive(each.max)
            expect(bodies(got)).toEqual(free.slice(0, each.max).map(({ body }) => body))
            for (const [at, message] of free.slice(0, each.max).entries()) {
              message.until = clock.now + 10_000
              message.receipt = got[at]?.ReceiptHandle
            }
          } else {
            const out = queue.filter(({ until }) => until > clock.now)
            const chosen = out[each.at % (out.length || 1)]
            if (!chosen) continue
            const input = { ReceiptHandle: chosen.receipt }
            if (each.kind === "delete") {
              expect((await ask("DeleteMessage", input)).status).toBe(200)
              queue = queue.filter((other) => other !== chosen)
            } else {
              await ask("ChangeMessageVisibility", { ...input, VisibilityTimeout: 0 })
              chosen.until = 0
            }
          }
        }
      }),
      params,
    )
  })

  test("a message made redeliverable by hand keeps its place", async () => {
    const { api, clock, receive, send } = open()
    for (const body of ["a1", "a2"]) await send(body, "a")
    await receive(1)
    const [first] = api.state.messagesIn("events.fifo")
    const message = first && api.state.messages.get(first.id)
    if (!message) throw new Error("the queue lost its message")
    api.state.putBack({ ...message, visibleAt: clock.now })
    expect(bodies(await receive(1))).toEqual(["a1"])
  })

  test("forgets a deduplication id once its five minutes are over", async () => {
    const { api, clock, send } = open()
    for (let at = 0; at < 20; at++) {
      await send(`a${at}`, "a")
      clock.now += 60_000
    }
    expect(api.state.deduplications.count()).toBe(5)
    const again = await send("a19", "a")
    expect(again.body.SequenceNumber).toBe("20".padStart(20, "0"))
  })
})

describe("a standard queue", () => {
  const jobs = { QueueUrl: "http://mock/000000000000/jobs" }

  test("deletes nothing when the receipt handle is left out", async () => {
    const { api, ask } = open()
    await ask("SendMessage", { ...jobs, MessageBody: "keep me" })
    for (const operation of ["DeleteMessage", "ChangeMessageVisibility"]) {
      const answer = await ask(operation, { ...jobs, VisibilityTimeout: 0 })
      expect(answer).toEqual({
        status: 400,
        body: {
          __type: "MissingParameter",
          message: "The request must contain the parameter ReceiptHandle.",
        },
      })
    }
    expect(api.state.messagesIn("jobs")).toHaveLength(1)
  })

  test("takes attributes far larger than a call can have arguments", async () => {
    const { ask } = open()
    const [text, raw] = ["x".repeat(300_000), "y".repeat(300_000)]
    const answer = await ask("SendMessage", {
      ...jobs,
      MessageBody: "large",
      MessageAttributes: {
        text: { DataType: "String", StringValue: text },
        raw: { DataType: "Binary", BinaryValue: btoa(raw) },
      },
    })
    expect(answer.status).toBe(200)
    const sized = (value: string) => {
      const size = Buffer.alloc(4)
      size.writeUInt32BE(value.length)
      return Buffer.concat([size, Buffer.from(value)])
    }
    const digest = createHash("md5")
    for (const [name, type, transport, value] of [
      ["raw", "Binary", 2, raw],
      ["text", "String", 1, text],
    ] as const)
      digest
        .update(sized(name))
        .update(sized(type))
        .update(Uint8Array.of(transport))
        .update(sized(value))
    expect(answer.body.MD5OfMessageAttributes).toBe(digest.digest("hex"))
  })
})
