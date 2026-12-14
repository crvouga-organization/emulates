import { expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import { createRuntime, type SlackRuntimeOptions } from "./src/index.js"

const channel = "C123"

test("chat.update clears stale blocks on a text edit and retains them on an attachment edit", async () => {
  const { runtime, call } = setup()
  const blocks = [{ type: "section", text: { type: "plain_text", text: "original" } }]
  const { ts } = await call("chat.postMessage", { channel, text: "hello", blocks })
  const check = async (edit: Record<string, unknown>, expected: unknown[]) => {
    const result = await call("chat.update", { channel, ts, ...edit })
    expect(result.ok).toBe(true)
    expect(result.message.blocks ?? []).toEqual(expected)
    const history = await call("conversations.history", { channel })
    expect(history.messages[0].blocks ?? []).toEqual(expected)
    expect(runtime.instance().messages()[0]?.blocks ?? []).toEqual(expected)
  }
  await check({ attachments: [{ text: "new" }] }, blocks)
  await check({ text: "replacement" }, [])
  await check({ blocks }, blocks)
  await check({ blocks: [] }, [])
})

test("strict threads verify a live same-channel parent before recording a reply", async () => {
  const { call, runtime, post } = setup({ settings: { strictThreads: true } })
  const { ts } = await post("root")
  const other = await call("chat.postMessage", { channel: "C234", text: "other" })
  const before = runtime.instance().messages()
  for (const missing of ["1000000000.000001", other.ts]) {
    expect((await post("orphan", missing)).error).toBe("thread_not_found")
    expect(runtime.instance().messages()).toEqual(before)
  }
  const child = await post("reply", ts)
  expect(child.ok).toBe(true)
  expect((await call("conversations.replies", { channel, ts })).messages[1].ts).toBe(child.ts)
  expect((await post("nested", child.ts)).error).toBe("thread_not_found")
  await call("chat.delete", { channel, ts })
  expect((await post("gone", ts)).error).toBe("thread_not_found")
  expect((await setup().post("standalone", "1000000000.000001")).ok).toBe(true)
})

test("thread summaries include only live public replies on both read paths", async () => {
  const { call, post } = setup()
  const { ts } = await post("root")
  const check = async (count: number, latest?: string) => {
    const history = await call("conversations.history", { channel })
    expect(history.messages).toHaveLength(1)
    const replies = await call("conversations.replies", { channel, ts })
    expect(replies.messages).toHaveLength(1 + count)
    for (const parent of [history.messages[0], replies.messages[0]]) {
      expect(parent.thread_ts).toBe(ts)
      expect(parent.reply_count).toBe(count)
      expect(parent.latest_reply).toBe(latest)
    }
  }
  const first = await post("one", ts)
  await check(1, first.ts)
  const second = await post("two", ts)
  expect(
    (await call("chat.postEphemeral", { channel, user: "U0ADA", text: "private", thread_ts: ts }))
      .ok,
  ).toBe(true)
  await check(2, second.ts)
  await call("chat.delete", { channel, ts: second.ts })
  await check(1, first.ts)
  await call("chat.delete", { channel, ts: first.ts })
  await check(0)
})
const setup = (options: SlackRuntimeOptions = {}) => {
  const runtime = createRuntime({ seed: 42, clock: { now: () => 1700000000000 }, ...options })
  const call = async (
    method: string,
    params: Record<string, unknown> = {},
    get = false,
    token = "xoxb-fixture",
    namespace = "default",
    status = 200,
  ) => {
    const url = new URL(`/api/${method}`, "http://mock.local")
    if (get)
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, String(value))
    const response = await runtime.fetch(
      new Request(url, {
        method: get ? "GET" : "POST",
        headers: {
          "content-type": "application/json; charset=utf-8",
          "x-mockingbird-namespace": namespace,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        ...(!get ? { body: JSON.stringify(params) } : {}),
      }),
    )
    expect(response.status).toBe(status)
    return JSON.parse(await response.text())
  }
  const post = (text: string, thread_ts?: string) =>
    call("chat.postMessage", { text, channel, thread_ts })
  return { runtime, call, post }
}

test("authenticated GET aliases use POST workspace state and errors", async () => {
  const { runtime, call, post } = setup()
  const { ts } = await post("parent")
  for (const method of [
    "conversations.history",
    "conversations.replies",
    "conversations.info",
    "conversations.members",
    "users.list",
  ]) {
    const args = { channel, ts }
    const result = await call(method, args, true)
    expect(result.ok).toBe(true)
    expect(result).toEqual(await call(method, args))
    expect((await call(method, args, true, "")).error).toBe("not_authed")
    expect((await call(method, args, true, "bad")).error).toBe("invalid_auth")
  }
  expect((await call("conversations.info", {}, true)).error).toBe("channel_not_found")
  expect(
    (await call("conversations.history", { channel }, true, "xoxb-fixture", "elsewhere")).error,
  ).toBe("channel_not_found")
  runtime.applyPreset("rate_limited", "default", { count: 1 })
  expect((await call("users.list", {}, true, "xoxb-fixture", "default", 429)).error).toBe(
    "ratelimited",
  )
})

test("history and replies filter same-second bounds before ordering and paging", async () => {
  const { post, call } = setup()
  const { ts } = await post("parent")
  const first = await post("one", ts)
  const second = await post("two", ts)
  await post("three", ts)
  await post("later")
  const texts = (r: { messages: { text: string }[] }) => r.messages.map((m) => m.text)
  for (const get of [false, true]) {
    const history = (args: Record<string, unknown>) =>
      call("conversations.history", { channel, ...args }, get)
    const replies = (args: Record<string, unknown>) =>
      call("conversations.replies", { channel, ts, ...args }, get)
    expect(texts(await history({ latest: ts, inclusive: true, limit: 1 }))).toEqual(["parent"])
    expect(texts(await history({ oldest: ts, inclusive: false }))).toEqual(["later"])
    expect(texts(await replies({ latest: second.ts }))).toEqual(["parent", "one"])
    expect(texts(await replies({ oldest: first.ts, latest: second.ts, inclusive: true }))).toEqual([
      "one",
      "two",
    ])
    expect(texts(await replies({ oldest: second.ts, inclusive: false }))).toEqual(["three"])
    const page = await replies({ limit: 2 })
    expect(page.has_more).toBe(true)
    const last = await replies({ limit: "2", cursor: page.response_metadata.next_cursor })
    expect(last.has_more).toBe(false)
    expect(last.response_metadata.next_cursor).toBe("")
    expect([...texts(page), ...texts(last)]).toEqual(["parent", "one", "two", "three"])
  }
})

test("thread_not_found distinguishes absent or deleted parents from an empty thread", async () => {
  const { call, post } = setup()
  const { ts } = await post("parent")
  expect((await call("conversations.replies", { channel, ts })).messages).toHaveLength(1)
  expect((await call("conversations.replies", { channel, ts: "1000000000.123456" })).error).toBe(
    "thread_not_found",
  )
  expect((await call("conversations.replies", { channel: "C99", ts })).error).toBe(
    "channel_not_found",
  )
  expect((await call("chat.delete", { channel, ts })).ok).toBe(true)
  expect((await call("conversations.replies", { channel, ts })).error).toBe("thread_not_found")
})

test("bot identity survives update and another reader, a human reply stays human", async () => {
  const { call, post, runtime } = setup()
  const parent = await post("parent")
  const ts = parent.ts
  const child = await post("reply", ts)
  const api = runtime.instance()
  const example = api.messages()[1]
  if (!example) throw Error("Expected a reply")
  const { bot_id: _, app_id: __, ...human } = example
  const humanTs = api.state.nextTs(1700000000000)
  api.state.outbox.record({
    ...human,
    user: "U0ADA",
    text: "human",
    ts: humanTs,
    id: `${channel}:${humanTs}`,
  })
  await call("chat.update", { channel, ts, text: "updated" })
  const history = await call("conversations.history", { channel }, true, "xoxp-reader")
  const replies = await call("conversations.replies", { channel, ts }, false, "xoxp-reader")
  for (const message of [...history.messages, ...replies.messages]) {
    if (message.ts === humanTs) continue
    const original = message.ts === ts ? parent.message : child.message
    expect(message).toMatchObject({
      user: original.user,
      bot_id: original.bot_id,
      app_id: original.app_id,
      team: original.team,
    })
  }
  expect(history.messages[0].text).toBe("updated")
  expect(replies.messages[2].user).toBe("U0ADA")
  expect(replies.messages[2].bot_id).toBeUndefined()
})

test("signed button click, single-use trigger, modal submit and explicit stale replay", async () => {
  const signingSecret = "fixture"
  const { call, runtime } = setup({
    interactions: {
      signingSecret,
      sink: async (request) => {
        const raw = await request.text()
        const timestamp = request.headers.get("x-slack-request-timestamp")
        const expected = createHmac("sha256", signingSecret)
          .update(["v0", timestamp, raw].join(":"))
          .digest("hex")
        expect(request.headers.get("x-slack-signature")).toBe(`v0=${expected}`)
        expect(request.headers.get("content-type")).toBe("application/x-www-form-urlencoded")
        return new Response("ack")
      },
    },
  })
  const { ts } = await call("chat.postMessage", {
    channel,
    text: "choose",
    blocks: [
      {
        block_id: "controls",
        type: "actions",
        elements: [
          {
            type: "button",
            text: { type: "plain_text", text: "Yes" },
            value: "a+b&c",
            action_id: "yes",
          },
        ],
      },
    ],
  })
  const controls = runtime.instance().interactions
  const input = { channel, ts, actionId: "yes", userId: "U1", teamId: "T0MOCKBIRD" }
  const click = await controls.click(input)
  const payload = JSON.parse(new URLSearchParams(click.body).get("payload") ?? "{}")
  expect(payload).toMatchObject({
    type: "block_actions",
    container: { message_ts: ts },
    message: { ts },
    actions: [{ action_id: "yes", value: "a+b&c" }],
  })
  expect(click.ack).toEqual({ status: 200, body: "ack" })
  const view = { type: "modal", callback_id: "answer", private_metadata: "item", blocks: [] }
  const open = { trigger_id: payload.trigger_id, view }
  expect((await call("views.open", open, false, "xoxb-fixture", "elsewhere")).ok).toBe(false)
  const modal = await call("views.open", open)
  expect(modal.ok).toBe(true)
  expect((await call("views.open", open)).ok).toBe(false)
  const values = { feedback: { message: { type: "plain_text_input", value: "hello" } } }
  const submit = await controls.submit({ viewId: modal.view.id, userId: "U1", values })
  expect(submit.payload).toMatchObject({
    type: "view_submission",
    view: { ...view, state: { values } },
  })
  await call("chat.update", { channel, ts, text: "done" })
  await expect(controls.click(input)).rejects.toThrow("action_not_found")
  await expect(controls.click({ ...input, teamId: "other" })).rejects.toThrow("invalid_actor")
  expect((await controls.replay(click.id, "U2")).payload).toMatchObject({
    user: { id: "U2" },
    message: { text: "choose" },
  })
  expect((await controls.replay(submit.id, "U3")).payload).toMatchObject({
    user: { id: "U3" },
    view: { state: { values } },
  })
  expect(controls.history()).toHaveLength(4)
})

test("seed human messages in a DM and channel without sending or impersonating them", async () => {
  const { runtime, call } = setup({ settings: { strictThreads: true } })
  const admin = (path: string, body: unknown, namespace = "default") =>
    runtime.fetch(
      new Request(`http://mock.local/__admin/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-mockingbird-namespace": namespace },
        body: JSON.stringify(body),
      }),
    )
  const dm = (await call("conversations.open", { users: "U0ADA" })).channel.id
  expect(dm).toStartWith("D")
  expect((await admin("users", { id: "UOTHER", name: "other" })).status).toBe(201)
  const root = {
    channel: "C0GENERAL",
    user: "U0ADA",
    ts: "1699999999.000001",
    text: "request",
    client_msg_id: "request-id",
  }
  expect((await admin("messages", root)).status).toBe(201)
  expect((await admin("messages", root)).status).toBe(409)
  expect((await admin("messages", { ...root, channel: dm })).status).toBe(201)
  expect(
    (
      await admin("messages", {
        ...root,
        channel: dm,
        thread_ts: root.ts,
        ts: "1699999999.000002",
        text: "more",
      })
    ).status,
  ).toBe(201)
  expect(
    (
      await admin("messages", {
        ...root,
        user: "UOTHER",
        thread_ts: root.ts,
        ts: "1699999999.000002",
        text: "unrelated",
      })
    ).status,
  ).toBe(201)
  expect(runtime.instance().messages()).toHaveLength(0)
  for (const target of [dm, root.channel]) {
    const response = await call("chat.postMessage", {
      channel: target,
      user: root.user,
      text: "bot response",
      thread_ts: root.ts,
    })
    expect(response.message.user).toBe("U0MOCKBOT")
    const history = await call("conversations.history", { channel: target })
    expect(history.messages).toHaveLength(1)
    expect(history.messages[0]).toMatchObject({
      user: "U0ADA",
      client_msg_id: "request-id",
      reply_count: 2,
    })
    const thread = await call("conversations.replies", { channel: target, ts: root.ts })
    expect(thread.messages.map((m: { user: string }) => m.user)).toEqual([
      "U0ADA",
      target === dm ? "U0ADA" : "UOTHER",
      "U0MOCKBOT",
    ])
    expect(thread.messages[0].bot_id).toBeUndefined()
    expect(thread.messages[2].bot_id).toBe("B0MOCKBOT")
    expect(
      (await call("chat.update", { channel: target, ts: root.ts, text: "forged" })).error,
    ).toBe("cant_update_message")
  }
  expect(runtime.instance().messages()).toHaveLength(2)
  expect(
    (
      await call(
        "conversations.history",
        { channel: root.channel },
        true,
        "xoxb-fixture",
        "another",
      )
    ).messages,
  ).toEqual([])
  await runtime.reset()
  expect((await call("conversations.history", { channel: root.channel })).messages).toEqual([])
})
