import { expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

type Contact = { id: string; created_at: number; updated_at: number }
type Page = {
  data: Contact[]
  total_count: number
  pages: { next?: { starting_after: string } }
}

const harness = () => {
  const runtime = createRuntime({ seed: 42 })
  runtime.clock.freeze()
  runtime.clock.set(Date.UTC(2025, 0, 1, 12))
  const request = (path: string, body: unknown, method = "POST") =>
    runtime.fetch(
      new Request(`http://mock.test${path}`, {
        method,
        headers: {
          authorization: "Bearer fixture",
          "content-type": "application/json",
          "Intercom-Version": "2.11",
        },
        body: JSON.stringify(body),
      }),
    )
  const call = async <T>(path: string, body: unknown, method = "POST") => {
    const response = await request(path, body, method)
    const result = await response.json()
    expect(response.status, JSON.stringify(result)).toBe(200)
    return result as T
  }
  const create = (external_id: string) => call<Contact>("/contacts", { role: "user", external_id })
  const contacts = (query: unknown, pagination?: unknown) =>
    call<Page>("/contacts/search", { query, pagination })
  const conversations = async (query: unknown) => {
    const result = await call<{ conversations: { id: string }[]; total_count: number }>(
      "/conversations/search",
      { query },
    )
    expect(result.total_count).toBe(result.conversations.length)
    return result.conversations.map(({ id }) => id)
  }
  const invalid = async (path: string, query: unknown) => {
    const response = await request(path, { query })
    expect(response.status).toBe(400)
    expect(await response.json()).toMatchObject({ errors: [{ code: "parameter_invalid" }] })
  }
  return { runtime, create, call, contacts, conversations, invalid }
}

test("conversation search resolves the source, participating teammates, contact and priority", async () => {
  const { create, call, conversations, invalid } = harness()
  const { id } = await create("test1")
  const { conversation_id } = await call<{ conversation_id: string }>("/conversations", {
    from: { type: "user", id },
    body: "Question",
  })
  await call(`/conversations/${conversation_id}/reply`, {
    type: "admin",
    admin_id: "1000001",
    message_type: "comment",
    body: "Answer",
  })
  for (const query of [
    { field: "source.body", operator: "~", value: "Question" },
    { field: "teammate_ids", operator: "IN", value: ["1000001"] },
    { field: "contact_ids", operator: "=", value: id },
    { field: "priority", operator: "=", value: "not_priority" },
    { field: "source.author.id", operator: "=", value: id },
    { field: "teammate_ids", operator: "IN", value: ["1000002", "1000003", "1000004", "1000001"] },
  ])
    expect(await conversations(query)).toEqual([conversation_id])
  for (const query of [
    { field: "source.body", operator: "~", value: "Answer" },
    { field: "teammate_ids", operator: "IN", value: ["1000002"] },
    { field: "teammate_ids", operator: "NIN", value: ["1000002", "1000003", "1000004", "1000001"] },
    { field: "priority", operator: "=", value: "priority" },
  ])
    expect(await conversations(query)).toEqual([])
  await invalid("/conversations/search", {
    field: "source.unknown",
    operator: "=",
    value: "Question",
  })
})

test("contact custom attribute searches reflect updates and skip missing attributes", async () => {
  const { create, call, contacts, invalid } = harness()
  const { id } = await create("test1")
  await create("test2")
  const tier = async (value: string) =>
    (await contacts({ field: "custom_attributes.tier", operator: "=", value })).data.map(
      (row) => row.id,
    )
  await call(`/contacts/${id}`, { custom_attributes: { tier: "gold" } }, "PUT")
  expect(await tier("gold")).toEqual([id])
  await call(`/contacts/${id}`, { custom_attributes: { tier: "silver" } }, "PUT")
  expect(await tier("gold")).toEqual([])
  expect(await tier("silver")).toEqual([id])
  for (const field of ["attributes.tier", "custom_attributes."])
    await invalid("/contacts/search", { field, operator: "=", value: "silver" })
})

test("contact timestamps compare UTC calendar days and preserve tied rows across pages", async () => {
  const { runtime, create, call, contacts, invalid } = harness()
  const first = await create("test1")
  const second = await create("test2")
  const value = first.created_at
  for (const field of ["created_at", "updated_at"]) {
    for (const operator of [">", "<"])
      expect((await contacts({ field, operator, value })).total_count).toBe(0)
    expect((await contacts({ field, operator: ">", value: 1 })).total_count).toBe(2)
    expect((await contacts({ field, operator: ">", value: value - 1 })).total_count).toBe(0)
    const query = { field, operator: "=", value: value + 1 }
    const page = await contacts(query, { per_page: 1 })
    expect(page.total_count).toBe(2)
    expect(page.pages.next?.starting_after).toBeString()
    const next = await contacts(query, {
      per_page: 1,
      starting_after: page.pages.next?.starting_after,
    })
    expect([...page.data, ...next.data].map((row) => row.id).sort()).toEqual(
      [first.id, second.id].sort(),
    )
  }
  runtime.clock.advance(86_400_000)
  await call(`/contacts/${first.id}`, { name: "Updated" }, "PUT")
  const updated = await contacts({ field: "updated_at", operator: ">", value })
  expect(updated.data).toMatchObject([
    { id: first.id, created_at: value, updated_at: value + 86_400 },
  ])
  expect((await contacts({ field: "created_at", operator: ">", value })).data).toEqual([])
  expect(
    (await contacts({ field: "updated_at", operator: "<", value: value + 86_400 })).data.map(
      (row) => row.id,
    ),
  ).toEqual([second.id])
  await invalid("/contacts/search", { field: "created_at", operator: "!=", value })
  await invalid("/contacts/search", { field: "updated_at", operator: ">", value: "yesterday" })
})

test("bulk membership handles duplicates, unknown IDs, complements and cursors", async () => {
  const { create, contacts } = harness()
  const first = await create("test1")
  const field = "external_id"
  expect(
    (await contacts({ field, operator: "IN", value: ["test1", "test2", "test3", "test4"] }))
      .total_count,
  ).toBe(1)
  const second = await create("test2")
  const third = await create("test3")
  // The 15-filter limit applies to AND/OR groups, not a single membership list.
  const values = Array.from({ length: 16 }, (_, i) => `test${i + 1}`)
  expect((await contacts({ field, operator: "IN", value: values })).total_count).toBe(3)
  const query = { field, operator: "IN", value: ["unknown", "test1", "test1", "test2"] }
  const page = await contacts(query, { per_page: 1 })
  expect(page.total_count).toBe(2)
  const next = await contacts(query, {
    per_page: 1,
    starting_after: page.pages.next?.starting_after,
  })
  expect([...page.data, ...next.data].map((row) => row.id).sort()).toEqual(
    [first.id, second.id].sort(),
  )
  expect(next.pages.next).toBeUndefined()
  expect((await contacts({ ...query, operator: "NIN" })).data.map((row) => row.id)).toEqual([
    third.id,
  ])
})

test("membership filters still require arrays of strings", async () => {
  const { invalid } = harness()
  for (const path of ["/contacts/search", "/conversations/search"]) {
    await invalid(path, { field: "id", operator: "IN", value: [] })
    await invalid(path, { field: "id", operator: "IN", value: "test1" })
    await invalid(path, { field: "id", operator: "NIN", value: ["test1", {}] })
    await invalid(path, { field: "id", operator: "=", value: ["test1"] })
  }
})
