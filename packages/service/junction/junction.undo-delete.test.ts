import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { VitalClient } from "@tryvital/vital-node"
import { defaultCorpus } from "./src/corpus.js"
import { createServer, type JunctionServer } from "./src/server.js"

const week = 7 * 86_400_000
const clientUserId = "patient-1"

describe("POST /v2/user/undo_delete", () => {
  let server: JunctionServer
  let client: VitalClient

  const request = async (path: string, method = "GET", body?: object, status = 200) => {
    const response = await fetch(server.url + path, {
      method,
      headers: { "x-vital-api-key": "fixture", "content-type": "application/json" },
      ...(body && { body: JSON.stringify(body) }),
    })
    expect(response.status).toBe(status)
    return response.json() as Promise<Record<string, unknown>>
  }
  const undo = (query: string, status: number) =>
    request(`/v2/user/undo_delete?${query}`, "POST", undefined, status)

  beforeEach(async () => {
    server = await createServer()
    client = new VitalClient({ apiKey: "fixture", environment: server.url })
    await request("/__admin/clock", "POST", { set: "2026-01-01T00:00:00Z", freeze: true })
  })
  afterEach(async () => {
    await server.close()
  })

  for (const selector of ["userId", "clientUserId"]) {
    test(`SDK restores by ${selector} with the same order and no provider connections`, async () => {
      const { userId } = await client.user.create({
        clientUserId,
        fallbackTimeZone: "America/Phoenix",
      })
      const user = await client.user.get(userId)
      await request(`/__admin/users/${userId}/connections`, "POST", { provider: "oura" }, 201)
      const order = await request(
        "/__admin/orders",
        "POST",
        {
          user_id: userId,
          lab_test_id: defaultCorpus.catalog.labTests[0]?.id,
        },
        201,
      )
      expect(await client.user.delete(userId)).toEqual({ success: true })
      await request(`/v2/user/${userId}`, "GET", undefined, 404)
      await request(`/v2/user/resolve/${clientUserId}`, "GET", undefined, 404)
      await request("/__admin/clock", "POST", { advance: week - 1 })
      const result = await client.user.undoDelete(
        selector === "userId" ? { userId } : { clientUserId },
      )
      expect(result).toEqual({ success: true })
      expect(await client.user.get(userId)).toEqual(user)
      expect(await request(`/v2/user/resolve/${clientUserId}`)).toEqual(
        await request(`/v2/user/${userId}`),
      )
      expect(await request(`/v2/user/providers/${userId}`)).toEqual({ providers: [] })
      expect(await request(`/v3/order/${order.id}`)).toMatchObject({ user_id: userId })
    })
  }

  test("rejects bad or unknown selectors without changing either user", async () => {
    const { userId } = await client.user.create({ clientUserId })
    const other = await client.user.create({ clientUserId: "other" })
    await client.user.delete(userId)
    for (const query of [
      "",
      "user_id=bad",
      "client_user_id=",
      `user_id=${userId}&client_user_id=${clientUserId}`,
    ]) {
      await undo(query, 422)
    }
    await undo("user_id=00000000-0000-4000-8000-000000000000", 404)
    await undo("client_user_id=missing", 404)
    expect(await client.user.get(other.userId)).toMatchObject({
      userId: other.userId,
      clientUserId: "other",
    })
    await undo(`user_id=${userId}`, 200)
  })

  test("reuse permanently invalidates the earlier deletion", async () => {
    const original = await client.user.create({ clientUserId })
    await client.user.delete(original.userId)
    const replacement = await client.user.create({ clientUserId })
    await undo(`user_id=${original.userId}`, 409)
    await undo(`client_user_id=${clientUserId}`, 409)
    expect(await request(`/v2/user/resolve/${clientUserId}`)).toMatchObject({
      user_id: replacement.userId,
    })
    await client.user.delete(replacement.userId)
    await undo(`user_id=${original.userId}`, 404)
    await undo(`client_user_id=${clientUserId}`, 200)
    expect(await client.user.get(replacement.userId)).toMatchObject({
      userId: replacement.userId,
      clientUserId,
    })
  })

  test("the deletion expires exactly seven days after DELETE", async () => {
    const { userId } = await client.user.create({ clientUserId })
    await client.user.delete(userId)
    await request("/__admin/clock", "POST", { advance: week })
    await undo(`user_id=${userId}`, 404)
    await undo(`client_user_id=${clientUserId}`, 404)
    await request(`/v2/user/${userId}`, "GET", undefined, 404)
  })
})
