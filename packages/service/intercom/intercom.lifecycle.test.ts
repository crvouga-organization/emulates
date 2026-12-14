import { describe, expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

const start = 1_800_000_000
const admin = { type: "admin", admin_id: "1000001" }

function setup() {
  const deliveries: unknown[] = []
  const app = createRuntime({
    seed: 42,
    webhooks: {
      urls: ["https://example.test/hook"],
      events: [
        "conversation.admin.assigned",
        "conversation.admin.opened",
        "conversation.admin.snoozed",
      ],
      fetch: async (request) => {
        deliveries.push(await request.json())
        return new Response(null, { status: 200 })
      },
    },
  })
  app.clock.freeze()
  app.clock.set(start * 1000)
  async function fixture(namespace = "default") {
    async function call(
      path: string,
      body?: unknown,
      method = body ? "POST" : "GET",
      status = 200,
    ) {
      const response = await app.fetch(
        new Request(`http://mock.local${path}`, {
          method,
          headers: {
            authorization: "Bearer fixture",
            "content-type": "application/json",
            "intercom-version": "2.11",
            "x-mockingbird-namespace": namespace,
          },
          body: JSON.stringify(body),
        }),
      )
      const result = (await response.json()) as Record<string, unknown>
      expect(response.status, JSON.stringify(result)).toBe(status)
      return result
    }
    const user = await call("/contacts", {
      role: "user",
      external_id: "test1",
      email: "one@example.com",
    })
    const root = await call("/conversations", {
      from: { type: "user", id: user.id },
      body: "Question",
    })
    const path = `/conversations/${root.conversation_id}`
    const manage = (message_type: string, fields = {}, status = 200) =>
      call(`${path}/parts`, { ...admin, message_type, ...fields }, "POST", status)
    const search = (field: string, value: string | number) =>
      call("/conversations/search", { query: { field, operator: "=", value } })
    const snooze = (delay = 60) => manage("snoozed", { snoozed_until: start + delay })
    const detail = () => call(path)
    return { call, manage, search, snooze, detail, user, path }
  }
  return { app, deliveries, fixture }
}

test("team and teammate assignment persist, filter by team, and identify the assignee in parts and webhooks", async () => {
  const { app, deliveries, fixture } = setup()
  const { call, manage, search, detail } = await fixture()
  await call(
    "/__admin/teams",
    {
      teams: ["2000001", "2000002"].map((id) => ({
        id,
        name: `Team ${id}`,
        admin_ids: ["1000001"],
      })),
    },
    "PUT",
  )
  for (const id of ["2000001", "2000002", "1000001"]) {
    const team = id !== "1000001"
    const owner = {
      team_assignee_id: team ? Number(id) : null,
      admin_assignee_id: team ? null : Number(id),
    }
    const part = { part_type: "assignment", assigned_to: { type: team ? "team" : "admin", id } }
    const assigned = await manage("assignment", { assignee_id: id })
    expect(assigned).toMatchObject(owner)
    expect(await detail()).toMatchObject(owner)
    expect(assigned.conversation_parts).toMatchObject({
      conversation_parts: expect.arrayContaining([expect.objectContaining(part)]),
    })
    expect((await search("team_assignee_id", 2000001)).total_count).toBe(id === "2000001" ? 1 : 0)
    await app.webhooks.idle()
    expect(deliveries.splice(0)).toMatchObject([
      {
        topic: "conversation.admin.assigned",
        data: { item: { ...owner, conversation_parts: { conversation_parts: [part] } } },
      },
    ])
    await manage("assignment", { assignee_id: "9999999" }, 404)
    expect(await detail()).toMatchObject({
      ...owner,
      conversation_parts: assigned.conversation_parts,
    })
    await app.webhooks.idle()
    expect(deliveries).toHaveLength(0)
  }
})

describe("snooze expiry", () => {
  test("reopens once at the deadline without fabricating an admin action", async () => {
    const { app, deliveries, fixture } = setup()
    const { snooze, detail, call, search } = await fixture()
    const before = await snooze()
    app.clock.advance(59_999)
    expect(await detail()).toMatchObject({ state: "snoozed", snoozed_until: start + 60 })
    app.clock.advance(1)
    const reopened = { state: "open", open: true, snoozed_until: null, updated_at: start + 60 }
    expect(await search("state", "open")).toMatchObject({
      total_count: 1,
      conversations: [reopened],
    })
    expect((await search("state", "snoozed")).total_count).toBe(0)
    expect(await call("/conversations")).toMatchObject({ conversations: [reopened] })
    app.clock.advance(30_000)
    expect(await detail()).toMatchObject({
      ...reopened,
      conversation_parts: before.conversation_parts,
    })
    await app.webhooks.idle()
    expect(deliveries).toMatchObject([{ topic: "conversation.admin.snoozed" }])
  })

  for (const action of ["close", "open", "snoozed", "reply"]) {
    test(`${action} supersedes the prior deadline`, async () => {
      const { app, fixture } = setup()
      const { snooze, manage, call, detail, path, user } = await fixture()
      await snooze()
      app.clock.advance(10_000)
      if (action === "reply") {
        await call(`${path}/reply`, {
          type: "user",
          intercom_user_id: user.id,
          message_type: "comment",
          body: "More",
        })
      } else if (action === "snoozed") await snooze(120)
      else await manage(action)
      app.clock.advance(60_000)
      expect(await detail()).toMatchObject({
        state: action === "close" ? "closed" : action === "snoozed" ? "snoozed" : "open",
        snoozed_until: action === "snoozed" ? start + 120 : null,
        updated_at: start + 10,
      })
    })
  }

  test("deadlines follow each namespace clock and survive snapshot restore", async () => {
    const { app, fixture } = setup()
    const first = await fixture()
    const other = await fixture("other")
    await first.snooze()
    await other.snooze()
    const snapshot = app.snapshots.create()
    app.namespaceClock().advance(90_000)
    expect(await first.detail()).toMatchObject({ state: "open", updated_at: start + 60 })
    expect((await other.detail()).state).toBe("snoozed")
    app.snapshots.restore(snapshot.id)
    expect((await first.detail()).state).toBe("snoozed")
    app.namespaceClock().advance(60_000)
    expect(await first.call("/conversations")).toMatchObject({ conversations: [{ state: "open" }] })
  })
})
