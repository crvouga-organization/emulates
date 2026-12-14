import { expect, test } from "bun:test"
import { calculate, outage, readPolicies } from "../pressure.js"

const now = Date.UTC(2026, 11, 15)
const workers = {
  id: crypto.randomUUID(),
  product_id: "workers",
  enabled: true,
  action: "usage_block",
  threshold_cents: 100,
  current_state: { status: "below_limit", balance_cents: 10, billing_period_end: null },
}
const objects = { ...workers, id: crypto.randomUUID(), product_id: "durable_objects" }
const list = (state: unknown) => ({
  success: true,
  result: [workers, { ...objects, current_state: state }],
})

test("valid balances with nullable period dates need only the list read", async () => {
  const doc = await readPolicies(async (path) => {
    expect(path).toBe("")
    return list(objects.current_state)
  }, now)
  expect(calculate(doc, 2500, 900, {}, now)?.metered).toBe(20)
})

test("recovers an omitted or stale balance from the matching policy only", async () => {
  for (const state of [
    undefined,
    { ...objects.current_state, billing_period_end: new Date(now).toISOString() },
  ]) {
    const paths: string[] = []
    const doc = await readPolicies(async (path) => {
      paths.push(path)
      return path ? { success: true, result: objects } : list(state)
    }, now)
    expect(paths).toEqual(["", `/${objects.id}`])
    expect(calculate(doc, 2500, 900, {}, now)?.metered).toBe(20)
  }
})

test("unavailable usage stays unknown and diagnostics contain no policy identifiers", async () => {
  const warnings: string[] = []
  const doc = await readPolicies(
    async (path) =>
      path
        ? {
            success: true,
            result: {
              ...objects,
              current_state: { status: "no_current_period", balance_cents: null },
            },
          }
        : list(undefined),
    now,
    (message) => warnings.push(message),
  )
  expect(calculate(doc, 2500, 900, {}, now)).toBeUndefined()
  expect(outage(doc.result, 2500, 900, now)).toEqual({
    checked: now,
    workers: "available",
    durable_objects: "no_current_period",
    fixed: 900,
    ceiling: 2500,
  })
  expect(warnings.join()).toContain("durable_objects billing: no_current_period")
  expect(warnings.join()).not.toContain(objects.id)
})

test("a different policy cannot supply the missing balance", async () => {
  await expect(
    readPolicies(
      async (path) => (path ? { success: true, result: workers } : list(undefined)),
      now,
    ),
  ).rejects.toThrow("changed")
})
