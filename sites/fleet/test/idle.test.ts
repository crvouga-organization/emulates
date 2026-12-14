import { expect, test } from "bun:test"
import { idleModel } from "../bench/idle.js"
import { issue, verify } from "../src/capability.js"

test("extended retention is authenticated, opt-in and prospective", async () => {
  const secret = crypto.randomUUID()
  const old = await issue(secret, false)
  const longer = await issue(secret, false, 0, true)
  expect((await verify(secret, longer.database, true))?.days).toBe(45)
  expect((await verify(secret, old.id))?.days).toBe(7)
  expect((await issue(secret, true, 0, true)).days).toBe(3)
  expect(await verify(secret, `ad${old.id.slice(2)}`)).toBeUndefined()
})

test("idle estimate includes churn, row, duration, transfer and operation cliffs", () => {
  const cold = idleModel({ compressed: 100000 })
  expect(cold.total).toBe(14.87)
  expect(idleModel({ changed: 0, compressed: 100000 }).total).toBe(14.27)
  expect(cold.puts).toBeLessThan(28_800 * 30)
  expect(idleModel({ changed: 0 }).puts).toBeLessThan(cold.puts)
  expect(idleModel({ seconds: 4 }).total).toBeGreaterThan(25)
  expect(idleModel({ outbound: 1048576 }).costs.transfer).toBeGreaterThan(0)
  expect(idleModel({ lifetimeDays: 7 }).costs.sqlite).toBeGreaterThan(25)
  expect(idleModel({ lifetimeDays: 30 }).costs.operations).toBeGreaterThan(0)
})

test("simulator distinguishes demand, admission, local shift and account headroom", async () => {
  const { simulate } = await import("../bench/simulate.js")
  expect(simulate([]).demand.total).toBe(14.87)
  expect(simulate(["--daily-active", "10000"]).deferredUploadsPerDay).toBeGreaterThan(0)
  expect(simulate(["--daily-active", "10000", "--local-percent", "90"]).deferredUploadsPerDay).toBe(
    0,
  )
  expect(simulate(["--retention", "7d"]).activationShortfallPerDay).toBeGreaterThan(0)
  expect(simulate(["--shared-gbs", "360000"]).admittedUpperBoundPerDay).toBe(0)
  expect(simulate(["--shared-gbs", "200000"]).demand.costs.compute).toBe(12.5)
  for (const days of [28, 29, 30, 31]) expect(simulate(["--days", String(days)]).days).toBe(days)
  for (const bad of [
    ["--storage", "1gb"],
    ["--days", "32"],
    ["--seconds", "NaN"],
    ["--retention", "0d"],
  ])
    expect(() => simulate(bad)).toThrow()
})
