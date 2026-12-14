import { expect, test } from "bun:test"
import { report } from "../src/report.js"

test("verified funding cannot lift the ceiling or cross UTC months", () => {
  const now = Date.UTC(2026, 11, 1)
  const input = {
    updated: now,
    ceiling: 2500,
    base: 1000,
    goal: 30000,
    fixed: 900,
    lag: 100,
    metered: 0,
    product: 0,
  }
  const verified = { asOf: now, recurring: 5000, donations: 3000 }
  expect(report({ ...input, verified }, now).budget).toBe(2500)
  expect(report({ ...input, verified: { ...verified, donations: 100 } }, now).budget).toBe(1075)
  expect(report({ ...input, verified: { ...verified, asOf: now - 1 } }, now).percent).toBe(0)
  expect(() => report({ ...input, updated: now - 1 }, now)).toThrow()
  expect(() => report(input, now + 900001)).toThrow()
  expect(() => report({ ...input, verified: { ...verified, active: -1 } }, now)).toThrow()
})
