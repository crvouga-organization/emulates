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

test("pacing projects only variable charges and recovers as the month progresses", () => {
  const now = Date.UTC(2026, 11, 1)
  const input = {
    updated: now,
    ceiling: 2500,
    base: 2500,
    goal: 30000,
    fixed: 900,
    lag: 100,
    metered: 100,
    product: 0,
    pace: true,
  }
  expect(report(input, now)).toMatchObject({ percent: 50, dailyCents: 45, daysLeft: 31 })
  expect(report({ ...input, metered: 0 }, now).percent).toBe(100)
  const later = now + 15 * 86400000
  expect(report({ ...input, updated: later }, later).percent).toBe(100)
  expect(report({ ...input, metered: 1500 }, now).percent).toBe(0)
})

test("account duration pressure leaves headroom before the first billing unit", () => {
  const now = Date.UTC(2026, 11, 16)
  const check = (gbSeconds: number, at = now) =>
    report(
      {
        updated: now,
        ceiling: 2500,
        base: 2500,
        goal: 30000,
        fixed: 900,
        lag: 100,
        metered: 0,
        product: 0,
        pace: true,
        verified: { asOf: at, gbSeconds },
      },
      now,
    )
  expect([0, 180000, 320000, 340000, 359999, 360000, 400001].map((n) => check(n).percent)).toEqual([
    100, 50, 25, 10, 10, 0, 0,
  ])
  expect(check(30000, Date.UTC(2026, 11, 2)).percent).toBe(50)
  expect(check(360000).durationPerDay).toBe(0)
  expect(check(400000, Date.UTC(2026, 10, 30)).durationPerDay).toBeUndefined()
  expect(() => check(-1)).toThrow()
})
