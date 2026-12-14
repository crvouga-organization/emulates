import { expect, test } from "bun:test"
import { createRuntime } from "./src/runtime.js"

function setup(scoped = true) {
  const app = createRuntime({
    seed: 42,
    adminPrefix: "/_controls",
    ...(scoped ? { projects: { "11": "token-a", "22": "token-b" } } : {}),
  })
  async function call(path: string, body?: object, method = body ? "POST" : "GET", ns?: string) {
    const res = await app.fetch(
      new Request(new URL(path, "http://mock.local"), {
        method,
        headers: {
          authorization: "Bearer fixture",
          "content-type": "application/json",
          ...(ns ? { "x-mockingbird-namespace": ns } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      }),
    )
    return { status: res.status, body: await res.json() }
  }
  return { app, call }
}
const a = "/api/projects/11/feature_flags/",
  b = "/api/projects/22/feature_flags/"
const flag = (key: string, rollout = 100, name = key) => ({
  key,
  name,
  active: true,
  filters: { groups: [{ properties: [], rollout_percentage: rollout }] },
})
test("flag search precedes count and pagination, preserving search and namespace links", async () => {
  const { call } = setup(false)
  for (const f of [flag("alpha"), flag("beta")]) await call(a, f, "POST", "test")
  const path = `${a}?search=beta&limit=1`
  expect((await call(path, undefined, "GET", "test")).body).toMatchObject({
    count: 1,
    next: null,
    results: [{ key: "beta" }],
  })
  await call(a, flag("beta-2"), "POST", "test")
  await call(a, flag("by-name", 100, "some BETA rollout"), "POST", "test")
  const first = (await call(path, undefined, "GET", "test")).body
  expect(first.count).toBe(3)
  const second = (await call(first.next)).body
  expect(second.results[0].key).toBe("beta-2")
  for (const link of [first.next, second.previous, second.next]) {
    const url = new URL(link)
    expect(url.searchParams.get("search")).toBe("beta")
    expect(url.pathname).toBe(`/_controls/ns/test${a}`)
  }
  expect((await call(second.previous)).body.results[0].key).toBe("beta")
  expect((await call(second.next)).body.results[0].key).toBe("by-name")
  expect((await call(`${a}?search=missing`, undefined, "GET", "test")).body).toMatchObject({
    count: 0,
    results: [],
  })
  expect((await call(b, undefined, "GET", "test")).body.count).toBe(4)
  for (const term of ["BETA_2", "beta 2", "-2"]) {
    expect(
      (await call(`${a}?search=${encodeURIComponent(term)}`, undefined, "GET", "test")).body
        .results,
    ).toMatchObject([{ key: "beta-2" }])
  }
  expect((await call(`${a}?search=.*(`, undefined, "GET", "test")).body.count).toBe(0)
  expect((await call(`${a}?search=${"a".repeat(201)}`)).status).toBe(400)
})
test("project-scoped keys, IDs, rollout and soft deletion do not cross projects", async () => {
  const { app, call } = setup()
  const first = (await call(a, flag("alpha"))).body
  expect((await call(b)).body.count).toBe(0)
  expect((await call(b + first.id)).status).toBe(404)
  const second = (await call(b, flag("alpha", 0))).body
  expect(second.id).not.toBe(first.id)
  expect((await call(b + first.id)).status).toBe(404)
  const evaluate = async (token: string) =>
    (await call("/flags/?v=2", { token, distinct_id: "fixture" })).body.flags.alpha
  expect((await evaluate("token-a")).enabled).toBe(true)
  expect((await evaluate("token-b")).enabled).toBe(false)
  expect((await call("/flags/?v=2", { token: "unmapped", distinct_id: "fixture" })).status).toBe(
    401,
  )
  await call(b + second.id, { name: "changed" }, "PATCH")
  expect((await call(a + first.id)).body.name).toBe("alpha")
  const snapshot = app.snapshot()
  await call(b + second.id, { deleted: true }, "PATCH")
  expect((await call(b)).body.count).toBe(0)
  expect((await call(a)).body.count).toBe(1)
  expect((await call(a, undefined, "GET", "other")).body.count).toBe(0)
  app.restore(snapshot)
  expect((await call(b)).body.count).toBe(1)
  await app.reset()
  expect((await call(a)).body.count).toBe(0)
})
