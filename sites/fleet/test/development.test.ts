import { expect, test } from "bun:test"
import { localFixture, localFleet } from "../local.js"

test("local projects share lazy runtimes within a run and reset between tests", async () => {
  const fleet = localFleet()
  try {
    const list = () =>
      fleet.fetch(
        "stripe",
        new Request("https://local.invalid/v1/customers", {
          headers: { authorization: "Bearer sk_test_mockingbird" },
        }),
      )
    const created = await fleet.fetch(
      "stripe",
      new Request("https://local.invalid/v1/customers", {
        method: "POST",
        body: new URLSearchParams({ email: "test@example.com" }),
        headers: { authorization: "Bearer sk_test_mockingbird" },
      }),
    )
    expect(created.status).toBe(200)
    await created.arrayBuffer()
    expect(((await (await list()).json()) as { data: unknown[] }).data).toHaveLength(1)
    await fleet.run("stripe", (runtime) => runtime.reset("default"))
    expect(((await (await list()).json()) as { data: unknown[] }).data).toHaveLength(0)
    const sql = await fleet.fetch(
      "postgres",
      new Request("https://local.invalid/__admin/sql/query", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sql: "select 42 as n" }),
      }),
    )
    expect(sql.status).toBe(200)
    expect(await sql.text()).toContain("42")
  } finally {
    await fleet.dispose()
  }
})

test("a fixture is seeded once and failed test changes cannot leak", async () => {
  let seeds = 0
  const fixture = await localFixture(async (fleet) => {
    seeds++
    const res = await fleet.fetch(
      "stripe",
      new Request("https://local.invalid/v1/customers", {
        method: "POST",
        headers: { authorization: "Bearer sk_test_mockingbird" },
      }),
    )
    expect(res.status).toBe(200)
    await res.arrayBuffer()
  })
  try {
    const changed = fixture.run(async (fleet) => {
      await fleet.run("stripe", (runtime) => runtime.reset("default"))
      throw Error("test failure")
    })
    const check = fixture.run(async (fleet) => {
      const response = await fleet.fetch(
        "stripe",
        new Request("https://local.invalid/v1/customers", {
          headers: { authorization: "Bearer sk_test_mockingbird" },
        }),
      )
      return ((await response.json()) as { data: unknown[] }).data.length
    })
    await expect(changed).rejects.toThrow("test failure")
    expect(await check).toBe(1)
    expect(seeds).toBe(1)
  } finally {
    await fixture.dispose()
  }
})
