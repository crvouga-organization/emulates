import { expect, test } from "bun:test"
import { IntercomAPI } from "./src/index.js"

const admin = { type: "admin", admin_id: "1000001" }
type Detail = {
  source: { body: string }
  conversation_parts: {
    total_count: number
    conversation_parts: {
      id: string
      body: string
      redacted: boolean
      attachments: { url: string }[]
    }[]
  }
}

async function fixture() {
  const api = new IntercomAPI({ now: () => 1_800_000_000_000, attachmentDownloads: {} })
  async function call<T = Detail>(path: string, body?: unknown, status = 200) {
    const response = await api.fetch(
      new Request(`http://mock.local${path}`, {
        method: body ? "POST" : "GET",
        headers: {
          authorization: "Bearer fixture",
          "content-type": "application/json",
          "Intercom-Version": "2.11",
        },
        body: JSON.stringify(body),
      }),
    )
    expect(response.status).toBe(status)
    return (await response.json()) as T
  }
  const user = await call<{ id: string }>("/contacts", { role: "user", external_id: "sample" })
  const create = async () =>
    (
      await call<{ conversation_id: string }>("/conversations", {
        from: { type: "user", id: user.id },
        body: "Question",
      })
    ).conversation_id
  const id = await create()
  const path = `/conversations/${id}`
  return { api, call, create, id, path }
}

test("detail returns the latest 500 parts in insertion order, separate from the source", async () => {
  const { api, call, id, path } = await fixture()
  await call(`${path}/reply`, { ...admin, message_type: "note", body: "note 1" })
  const record = api.state.conversations.get(id)
  const first = record?.parts[0]
  if (!record || !first) throw new Error("Missing note")
  for (const count of [499, 500, 501]) {
    while (record.parts.length < count) {
      record.parts.push({
        ...first,
        id: api.state.nextPartId(),
        body: `<p>note ${record.parts.length + 1}</p>`,
      })
    }
    api.state.conversations.update(id, record)
    for (const plaintext of [false, true]) {
      const detail = await call(path + (plaintext ? "?display_as=plaintext" : ""))
      const render = (body: string) => (plaintext ? body : `<p>${body}</p>`)
      expect(detail.source.body).toBe(render("Question"))
      const parts = detail.conversation_parts
      expect(parts.total_count).toBe(count)
      expect(parts.conversation_parts.map((p) => p.body)).toEqual(
        record.parts.slice(-500).map((_, i) => render(`note ${Math.max(1, count - 499) + i}`)),
      )
    }
  }
  expect(api.state.conversations.get(id)?.parts[0]).toEqual(first)
})

test("redaction is scoped to a part, removes downloads and survives repeated requests", async () => {
  const { api, call, create, id, path } = await fixture()
  const reply = { ...admin, message_type: "comment" }
  await call(`${path}/reply`, {
    ...reply,
    body: "private text",
    attachment_files: [{ name: "file.txt", content_type: "text/plain", data: "YWJj" }],
  })
  const original = await call(`${path}/reply`, { ...reply, body: "sibling" })
  const [part, sibling] = original.conversation_parts.conversation_parts
  const url = part?.attachments[0]?.url
  if (!part || !url || !sibling) throw new Error("Missing upload")
  const redact = { type: "conversation_part", conversation_id: id, conversation_part_id: part.id }
  await call("/conversations/redact", { ...redact, conversation_id: await create() }, 404)
  expect(await call<Detail>(path)).toEqual(original)
  expect((await api.fetch(new Request(url))).status).toBe(200)
  const result = await call("/conversations/redact", redact)
  expect(await call<Detail>("/conversations/redact", redact)).toEqual(result)
  expect((await api.fetch(new Request(url))).status).toBe(404)
  for (const suffix of ["", "?display_as=plaintext"]) {
    const detail = await call(path + suffix)
    expect(JSON.stringify(detail)).not.toContain("private text")
    const parts = detail.conversation_parts.conversation_parts
    expect(parts[0]).toMatchObject({
      id: part.id,
      redacted: true,
      attachments: [],
      body: suffix ? "This message was deleted" : "<p><i>This message was deleted</i></p>",
    })
    expect(parts[1]).toEqual({ ...sibling, body: suffix ? "sibling" : "<p>sibling</p>" })
  }
  const closed = await call(`${path}/parts`, { ...admin, message_type: "close" })
  await call(
    "/conversations/redact",
    { ...redact, conversation_part_id: closed.conversation_parts.conversation_parts.at(-1)?.id },
    400,
  )
  expect(await call<Detail>(path)).toEqual(closed)
})
