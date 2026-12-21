import { expect, test } from "bun:test"
import type { DurableObjectState, WebSocket as Socket } from "@cloudflare/workers-types"
import { initialState } from "../src/state.js"
import { TcpSessions } from "../src/tcp.js"

function message(sql?: string) {
  const body = Buffer.from(
    sql === undefined ? "\0\x03\0\0user\0postgres\0database\0postgres\0\0" : `${sql}\0`,
  )
  const frame = new Uint8Array(body.length + (sql === undefined ? 4 : 5))
  if (sql !== undefined) frame[0] = 81
  new DataView(frame.buffer).setInt32(sql === undefined ? 0 : 1, body.length + 4)
  frame.set(body, frame.length - body.length)
  return frame.buffer
}

test("idle PostgreSQL wakes with its backend identity, settings and limits, with no idle renewals", async () => {
  const requests: string[] = []
  const budget = {
    getByName: () => ({
      fetch: async (req: Request) => {
        requests.push(new URL(req.url).pathname)
        return new Response(null, { status: 204 })
      },
    }),
  }
  let attachment = { name: "postgres", shard: "tcp-a", created: Date.now(), active: false } as {
    name: string
    shard: string
    created: number
    active: boolean
    saved?: { checkpoint: string; frames: number }
  }
  let output = ""
  const ws = {
    readyState: 1,
    close() {
      this.readyState = 3
    },
    send(bytes: Uint8Array) {
      output += Buffer.from(bytes).toString()
    },
    deserializeAttachment: () => structuredClone(attachment),
    serializeAttachment(value: typeof attachment) {
      attachment = structuredClone(value)
    },
  }
  const socket = ws as unknown as Socket
  const ctx = {
    getWebSockets: () => [socket],
    waitUntil() {},
    storage: {
      transactionSync(fn: () => void) {
        fn()
      },
      sql: {
        exec: (q: string) =>
          q === "SELECT usage FROM fleet"
            ? { one: () => ({ usage: JSON.stringify(initialState()) }) }
            : [],
      },
    },
  } as unknown as DurableObjectState
  let fleet = new TcpSessions(ctx, budget)
  async function send(sql?: string) {
    output = ""
    await fleet.message(socket, message(sql))
    await Bun.sleep(5)
    expect(ws.readyState).toBe(1)
  }
  async function extended(...messages: [type: string, body: string][]) {
    output = ""
    const frames = messages.map(([type, body]) => {
      const frame = Buffer.alloc(body.length + 5)
      frame.write(type)
      frame.writeInt32BE(body.length + 4, 1)
      frame.write(body, 5, "latin1")
      return frame
    })
    await fleet.message(socket, new Uint8Array(Buffer.concat(frames)).buffer)
    await Bun.sleep(5)
    expect(ws.readyState).toBe(1)
  }
  try {
    await send()
    expect(attachment.saved).toBeDefined()
    const { pid, secret } = JSON.parse(attachment.saved?.checkpoint ?? "{}")
    expect(Number.isInteger(secret)).toBe(true)
    await send("set application_name = 'hibernation_test'")
    expect(attachment.saved?.frames).toBe(3998)
    await Bun.sleep(1100)
    expect(requests).toEqual(["/seconds/5"])
    await send("show application_name")
    expect(output).toContain("hibernation_test")
    expect(requests).toHaveLength(1)
    fleet = new TcpSessions(ctx, budget)
    await send("show application_name")
    expect(output).toContain("hibernation_test")
    expect(requests).toHaveLength(1)
    expect(attachment.saved?.frames).toBe(3996)
    const resumed = JSON.parse(attachment.saved?.checkpoint ?? "{}")
    expect(resumed.pid).toBe(pid)
    expect(resumed.secret === secret).toBe(true)
    // Drivers send parameterized queries through the unnamed statement and never close it.
    // The session must still sleep, and may Bind that statement again on a new isolate.
    await extended(["P", "\0select 'unnamed_' || (41 + 1)\0\0\0"], ["S", ""])
    expect(attachment.saved).toBeDefined()
    fleet = new TcpSessions(ctx, budget)
    await extended(["B", "\0\0\0\0\0\0\0\0"], ["E", "\0\0\0\0\0"], ["S", ""])
    expect(output).toContain("unnamed_42")
    expect(attachment.saved).toBeDefined()
    await send("begin")
    expect(attachment.saved).toBeUndefined()
    await send("rollback")
    expect(attachment.saved).toBeDefined()
    await send("select pg_advisory_lock(42)")
    expect(attachment.saved).toBeUndefined()
    await send("select pg_advisory_unlock(42)")
    expect(attachment.saved).toBeDefined()
    await send("listen changes")
    expect(attachment.saved).toBeUndefined()
    await send("unlisten *")
    expect(attachment.saved).toBeDefined()
    await fleet.message(socket, message("select 1").slice(0, 3))
    expect(attachment.saved).toBeUndefined()
    const cold = new TcpSessions(ctx, budget)
    await cold.message(socket, message("select 2"))
    expect(ws.readyState).toBe(3)
  } finally {
    fleet.close()
  }
})
