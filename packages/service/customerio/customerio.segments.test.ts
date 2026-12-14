import { describe, expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

const harness = () => {
  const runtime = createRuntime()
  const call = (path: string, body?: unknown, namespace = "team-a") =>
    runtime.fetch(
      new Request(`http://mock.test${path}`, {
        method: path === "/__admin/content" ? "PUT" : body === undefined ? "GET" : "POST",
        headers: {
          authorization: path === "/v1/identify" ? `Basic ${btoa("fixture:")}` : "Bearer fixture",
          "content-type": "application/json",
          "x-mockingbird-namespace": namespace,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    )
  const read = async (path: string, namespace?: string) => {
    const response = await call(path, undefined, namespace)
    expect(response.status).toBe(200)
    return response.json()
  }
  return { call, read }
}

const alpha = { id: 7, name: "Alpha", description: "First group" }
const beta = { id: 8, name: "Beta", description: "Second group" }

describe("manual segment fixtures (#1185)", () => {
  test("shared members, ordered pages and counts follow replacements", async () => {
    const { call, read } = harness()
    for (const userId of ["one", "two", "three"]) {
      expect(
        (await call("/v1/identify", { userId, traits: { email: `${userId}@example.com` } })).status,
      ).toBe(200)
    }
    const seed = (members: string[]) =>
      call("/__admin/content", {
        segments: [
          { ...alpha, members },
          { ...beta, members: ["one"] },
        ],
      })
    expect((await seed(["one", "two"])).status).toBe(200)
    expect(await read("/v1/segments")).toEqual({ segments: [alpha, beta] })
    expect(await read("/v1/customers/one/segments")).toEqual({ segments: [alpha, beta] })
    expect(await read("/v1/customers/two/segments")).toEqual({ segments: [alpha] })
    expect(await read("/v1/customers/two%40example.com/segments?id_type=email")).toEqual({
      segments: [alpha],
    })
    expect(await read("/v1/customers/three/segments")).toEqual({ segments: [] })
    expect((await call("/v1/customers/missing/segments")).status).toBe(404)
    expect(await read("/v1/segments/7/customer_count")).toEqual({ segment_id: 7, count: 2 })
    const first = (await read("/v1/segments/7/membership?limit=1")) as {
      next: string
      segment_id: number
      ids: string[]
      identifiers: unknown[]
    }
    expect(first).toEqual({
      segment_id: 7,
      ids: ["one"],
      identifiers: [{ id: "one", email: "one@example.com", cio_id: expect.any(String) }],
      next: expect.any(String),
    })
    const page = `?limit=1&start=${encodeURIComponent(first.next)}`
    expect(
      (await call("/v1/identify", { userId: "two", traits: { email: "new@example.com" } })).status,
    ).toBe(200)
    expect(await read(`/v1/segments/7/membership${page}`)).toEqual({
      segment_id: 7,
      ids: ["two"],
      identifiers: [{ id: "two", email: "new@example.com", cio_id: expect.any(String) }],
    })
    expect((await call(`/v1/segments/8/membership${page}`)).status).toBe(400)
    expect((await seed(["two", "two"])).status).toBe(400)
    expect((await seed(["three"])).status).toBe(200)
    expect(await read("/v1/segments/7/customer_count")).toEqual({ segment_id: 7, count: 1 })
    expect(await read("/v1/segments/7/membership")).toMatchObject({ ids: ["three"] })
    expect(await read("/v1/customers/one/segments")).toEqual({ segments: [beta] })
    expect(await read("/v1/customers/three/segments")).toEqual({ segments: [alpha] })
  })

  test("an empty audience survives invalid replacements and a different namespace's reset", async () => {
    const { call, read } = harness()
    expect((await call("/__admin/content", { segments: [alpha] })).status).toBe(200)
    expect((await call("/__admin/content", { segments: [beta] }, "team-b")).status).toBe(200)
    for (const segments of [[beta, beta], [{ ...alpha, members: ["missing"] }]]) {
      expect((await call("/__admin/content", { segments })).status).toBe(400)
    }
    expect(await read("/v1/segments/7/membership")).toEqual({
      segment_id: 7,
      ids: [],
      identifiers: [],
    })
    expect(await read("/v1/segments/7/customer_count")).toEqual({ segment_id: 7, count: 0 })
    for (const operation of ["membership", "customer_count"]) {
      expect((await call(`/v1/segments/8/${operation}`)).status).toBe(404)
    }
    for (const query of ["limit=0", "limit=30001", "start=bad"]) {
      expect((await call(`/v1/segments/7/membership?${query}`)).status).toBe(400)
    }
    expect((await call("/__admin/reset?namespace=team-b", {}, "team-b")).status).toBe(200)
    expect(await read("/v1/segments", "team-b")).toEqual({ segments: [] })
    expect(await read("/v1/segments")).toEqual({ segments: [alpha] })
  })
})
