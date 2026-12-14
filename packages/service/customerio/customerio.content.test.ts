import { describe, expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

const workspace = async (content: unknown) => {
  const runtime = createRuntime()
  const seeded = await runtime.fetch(
    new Request("http://mock.test/__admin/content", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(content),
    }),
  )
  expect(seeded.status).toBe(200)
  return async (path: string, status = 200, key = "fixture") => {
    const response = await runtime.fetch(
      new Request(`http://mock.test/v1/${path}`, {
        headers: key ? { authorization: `Bearer ${key}` } : {},
      }),
    )
    expect(response.status).toBe(status)
    return (await response.json()) as Record<string, unknown>
  }
}

describe("campaign details and actions", () => {
  test("actions follow fixture order, with a cursor scoped to one campaign", async () => {
    const actions = Array.from({ length: 11 }, (_, i) => ({ id: 20 - i, name: `Step ${i}` }))
    const read = await workspace({
      campaigns: [
        { id: 7, name: "Welcome", actions },
        { id: 8, actions: [{ id: 20, name: "Reminder" }] },
        { id: 9 },
      ],
    })
    expect(await read("campaigns/7")).toMatchObject({ campaign: { id: 7, name: "Welcome" } })
    const first = await read("campaigns/7/actions")
    expect(first.actions).toEqual(actions.slice(0, 10))
    expect(first.next).toBeString()
    const query = `?start=${encodeURIComponent(String(first.next))}`
    expect(await read(`campaigns/7/actions${query}`)).toEqual({ actions: actions.slice(10) })
    await read(`campaigns/8/actions${query}`, 400)
    await read("campaigns/7/actions?start=invalid", 400)
    expect(await read("campaigns/7/actions/20")).toEqual({ action: actions[0] })
    expect(await read("campaigns/8/actions/20")).toEqual({ action: { id: 20, name: "Reminder" } })
    expect(await read("campaigns/9/actions")).toEqual({ actions: [] })
    await read("campaigns/8/actions/19", 404)
    await read("campaigns/10", 404)
    await read("campaigns/10/actions", 404)
    await read("campaigns/7/actions/20", 401, "")
  })
})

describe("newsletter details and variants", () => {
  test("localized variants and A/B tests keep their own IDs under one parent", async () => {
    const contents = [
      { id: 31, language: "en", name: "A", subject: "Hello", body: "Hello there" },
      { id: 32, language: "en", name: "B", subject: "Welcome", body: "Welcome back" },
      { id: 33, language: "fr", name: "A", subject: "Bonjour", body: "Bonjour à tous" },
    ]
    const read = await workspace({
      newsletters: [{ id: 23, name: "Digest", contents }, { id: 24 }],
    })
    const { newsletter } = await read("newsletters/23")
    expect(newsletter).toMatchObject({ id: 23, name: "Digest", content_ids: [31, 32, 33] })
    expect(newsletter).not.toHaveProperty("contents")
    expect(await read("newsletters/23/contents")).toEqual({ contents })
    for (const content of contents) {
      expect(await read(`newsletters/23/contents/${content.id}`)).toEqual({ content })
    }
    expect(await read("newsletters/24/contents")).toEqual({ contents: [] })
    await read("newsletters/24/contents/31", 404)
    await read("newsletters/25", 404)
    await read("newsletters/25/contents", 404)
    await read("newsletters/23/contents/31", 401, "")
  })
})
