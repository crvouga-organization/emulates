import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { ceiling, DURATION_TARGET, RELAY_PER_SECOND } from "../bench/ceiling.js"
import { EXTENDED, MESSAGE_CPU_MS, TCP_SECONDS } from "../src/tcp-budget.js"

// The fixed bill is $5 Workers Paid plus the $4 relay. However the pools are spent,
// abuse may add at most this much on top, and never cross a billing cliff.
const FIXED = 9
const ABUSE = 1.5

for (const mode of ["standard", "extended"] as const)
  test(`every pool spent every day by an attacker stays a small, fixed bill (${mode})`, () => {
    const { month, bills, total } = ceiling(mode)
    // Duration bills a whole million GB-s at once: stay well inside the inclusion.
    expect(month.gbSeconds).toBeLessThanOrEqual(260_000)
    expect(month.gbSeconds).toBeLessThanOrEqual(DURATION_TARGET)
    expect(bills.duration).toBe(0)
    expect(bills.rows).toBe(0)
    expect(bills.storage).toBe(0)
    expect(month.rowsWritten).toBeLessThan(50e6)
    expect(month.storedGB).toBeLessThan(5)
    expect(month.r2StoredGB).toBeLessThan(10)
    expect(month.relayGiB).toBeLessThan(500)
    expect(bills.archive).toBe(0)
    expect(total).toBeLessThanOrEqual(FIXED + ABUSE)
  })

test("the deployed limits are the ones the ceiling assumes", () => {
  const wrangler = JSON.parse(
    readFileSync(new URL("../../docs/wrangler.jsonc", import.meta.url), "utf8"),
  ) as {
    assets: { run_worker_first: boolean | string[] }
    limits: { cpu_ms: number }
    ratelimits: { name: string; simple: { period: number } }[]
  }
  // Static docs assets must bypass the Worker directly so traffic doesn't burn invocations.
  expect(Array.isArray(wrangler.assets.run_worker_first)).toBe(true)
  expect(wrangler.assets.run_worker_first).toContain("!/_astro/*")
  expect(wrangler.assets.run_worker_first).toContain("!/tcp/*")
  for (const rule of wrangler.assets.run_worker_first as string[]) {
    expect(rule.startsWith("!/v1")).toBe(false)
    expect(rule.startsWith("!/f/")).toBe(false)
    expect(rule.startsWith("!/healthz")).toBe(false)
  }
  // A TCP message is charged the most CPU one invocation may burn.
  expect(wrangler.limits.cpu_ms).toBe(MESSAGE_CPU_MS)
  expect(wrangler.ratelimits.map((r) => r.name).sort()).toEqual(["CREATE_LIMIT", "SOURCE_LIMIT"])
  for (const limit of wrangler.ratelimits) expect([10, 60]).toContain(limit.simple.period)
  expect(RELAY_PER_SECOND).toBe(1)
  const publish = readFileSync(
    new URL("../../../.github/workflows/publish.yml", import.meta.url),
    "utf8",
  )
  expect(publish).toContain(`then ${EXTENDED.seconds} else ${TCP_SECONDS} end`)
})
