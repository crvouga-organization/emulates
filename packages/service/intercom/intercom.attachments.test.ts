import { expect, test } from "bun:test"
import { createRuntime, type IntercomRuntime, type PartRecord } from "./src/index.js"
import { createServer } from "./src/server.js"

const admin = { type: "admin", admin_id: "1000001", message_type: "comment" }
const upload = (body: string, contentType = "text/plain") => ({
  ...admin,
  body,
  attachment_files: [{ name: "foo.txt", content_type: contentType, data: "YWJj" }],
})

const multipart = (body: string, contentType = "text/plain") => {
  const form = new FormData()
  for (const [key, value] of Object.entries({ ...admin, body })) form.set(key, value)
  form.append(
    "attachment_files[]",
    new Blob([new Uint8Array([0, 255, 1])], { type: contentType }),
    "foo.txt",
  )
  return form
}

const fixture = async (
  runtime: IntercomRuntime,
  namespace = "default",
  origin = "http://mock.local",
) => {
  const post = (path: string, data: object) =>
    runtime.fetch(
      new Request(origin + path, {
        method: "POST",
        headers: {
          authorization: "Bearer fixture",
          "Intercom-Version": "2.11",
          "x-mockingbird-namespace": namespace,
          ...(data instanceof FormData ? {} : { "content-type": "application/json" }),
        },
        body: data instanceof FormData ? data : JSON.stringify(data),
      }),
    )
  const contact = (await (
    await post("/contacts", { role: "user", external_id: "test1", email: "one@example.com" })
  ).json()) as { id: string }
  const root = (await (
    await post("/conversations", { from: { type: "user", id: contact.id }, body: "Question" })
  ).json()) as { conversation_id: string }
  const reply = (data: object) => post(`/conversations/${root.conversation_id}/reply`, data)
  const attach = async (data: object) => {
    const result = await reply(data)
    expect(result.status).toBe(200)
    const response = (await result.json()) as {
      conversation_parts: { conversation_parts: PartRecord[] }
    }
    const part = response.conversation_parts.conversation_parts.at(-1)
    const attachment = part?.attachments[0]
    if (!attachment) throw new Error("Missing attachment")
    expect(attachment).not.toHaveProperty("data")
    return attachment
  }
  return { reply, attach, state: runtime.instance(namespace).state }
}

test("loopback downloads preserve JSON and multipart bytes, expire, and reset independently of filenames", async () => {
  const server = await createServer({ attachmentDownloads: { ttlMs: 60000 } })
  try {
    const { attach, state } = await fixture(server.runtime, "default", server.url)
    const first = await attach(upload("one"))
    const second = await attach(multipart("two"))
    expect(first.name).toBe(second.name)
    expect(first.url).not.toBe(second.url)
    expect(new URL(first.url).origin).toBe(new URL(server.url).origin)
    expect(new URL(second.url).origin).toBe(new URL(server.url).origin)
    const download = await fetch(first.url)
    expect(download.headers.get("content-type")).toBe("text/plain")
    expect(download.headers.get("content-length")).toBe("3")
    expect(await download.text()).toBe("abc")
    expect(new Uint8Array(await (await fetch(second.url)).arrayBuffer())).toEqual(
      new Uint8Array([0, 255, 1]),
    )
    server.runtime.clock.advance(60000)
    expect((await fetch(first.url)).status).toBe(410)
    expect((await fetch(`${server.url}/__admin/reset`, { method: "POST" })).ok).toBe(true)
    expect(state.uploads.list()).toEqual([])
    expect((await fetch(second.url)).status).toBe(404)
  } finally {
    await server.close()
  }
})

test("origin override and namespace isolation apply to local uploads only", async () => {
  const runtime = createRuntime({
    adminPrefix: "/control",
    attachmentDownloads: { origin: "http://localhost:8888" },
  })
  const one = await fixture(runtime, "one")
  const two = await fixture(runtime, "two")
  const first = await one.attach(upload("one"))
  await two.attach(upload("two"))
  expect(new URL(first.url).origin).toBe("http://localhost:8888")
  expect(await (await runtime.fetch(new Request(first.url))).text()).toBe("abc")
  const get = (namespace: string) =>
    runtime.fetch(new Request(first.url, { headers: { "x-mockingbird-namespace": namespace } }))
  expect((await get("two")).status).toBe(404)
  expect(await (await get("one")).text()).toBe("abc")
  const url = "https://example.invalid/remote.txt"
  expect((await one.attach({ ...admin, body: "link", attachment_urls: [url] })).url).toBe(url)
  expect(one.state.uploads.list()).toHaveLength(1)
})

for (const [name, send] of [
  ["JSON", upload],
  ["multipart", multipart],
] as const) {
  test(`${name} policy rejects atomically and permits one corrected retry`, async () => {
    let delivered = 0
    const error = { status: 422, code: "fixture_rejected", message: "Attachment rejected" }
    const runtime = createRuntime({
      attachmentPolicy: { requireBody: true, deniedContentTypes: ["image/webp"], error },
      attachmentDownloads: {},
      webhooks: {
        urls: ["http://example.invalid/hook"],
        fetch: async () => {
          delivered++
          return new Response(null)
        },
      },
    })
    const { state, reply, attach } = await fixture(runtime)
    const before = state.conversations.list()
    const outbox = state.outbox.list()
    for (const payload of [send("  "), send("text", "image/webp")]) {
      const response = await reply(payload)
      expect(response.status).toBe(error.status)
      expect(await response.json()).toMatchObject({
        type: "error.list",
        errors: [{ code: error.code, message: error.message }],
      })
    }
    await runtime.webhooks.idle()
    expect(delivered).toBe(0)
    expect(state.conversations.list()).toEqual(before)
    expect(state.uploads.list()).toHaveLength(0)
    expect(state.outbox.list()).toEqual(outbox)
    await attach(send("text"))
    await runtime.webhooks.idle()
    expect(delivered).toBe(1)
    expect(state.conversations.list()[0]?.value.parts).toHaveLength(1)
    expect(state.outbox.list()).toHaveLength(outbox.length + 1)
  })
}

test("default replies remain permissive and discard uploaded bytes", async () => {
  const { attach, state } = await fixture(createRuntime())
  const file = await attach(upload("", "image/webp"))
  expect(new URL(file.url).hostname).toBe("downloads.intercomcdn.com")
  expect(state.uploads.list()).toHaveLength(0)
})
