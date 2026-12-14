import { expect, test } from "bun:test"
import { createRuntime } from "./src/index.js"

test("partial ingestion, project scoping, scripted failures and reset", async () => {
  const rt = createRuntime({
    fixture: {
      projects: ["a", "b"].map((name) => ({ name, publicKey: name, secretKey: "fixture" })),
      faults: [429, 503],
      reject: ["bad"],
    },
  })
  const timestamp = "2026-01-01T00:00:00Z"
  const batch = ["trace-create", "span-create", "score-create", "bad"].map((type, i) => ({
    type,
    id: type,
    timestamp,
    body: {
      id: String(i),
      traceId: "0",
      name: "fixture",
      startTime: timestamp,
      value: 1,
      dataType: "NUMERIC",
    },
  }))
  const post = (name: string, ns = "default") =>
    rt.fetch(
      new Request("http://local/api/public/ingestion", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Basic ${btoa(`${name}:fixture`)}`,
          "x-mockingbird-namespace": ns,
        },
        body: JSON.stringify({ batch }),
      }),
    )
  expect((await post("bad")).status).toBe(401)
  for (const name of ["a", "b"]) {
    for (const code of [429, 503]) expect((await post(name)).status).toBe(code)
    const res = await post(name)
    expect(res.status).toBe(207)
    const report = await res.json()
    expect(report.successes.map((e: { id: string }) => e.id)).toEqual(
      batch.slice(0, 3).map((e) => e.id),
    )
    expect(report.errors[0].id).toBe("bad")
  }
  expect(
    rt.instance().accepted.list({ where: (r) => r.traceId === "0" && r.project === "b" }),
  ).toHaveLength(3)
  expect(rt.instance().accepted.count()).toBe(6)
  expect(rt.instance("other").accepted.count()).toBe(0)
  await rt.reset()
  expect(rt.instance().accepted.count()).toBe(0)
})
