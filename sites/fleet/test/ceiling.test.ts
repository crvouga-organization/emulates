import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import hosting from "../../../hosting.json" with { type: "json" }
import { ceiling, DURATION_TARGET, RELAY_PER_SECOND } from "../bench/ceiling.js"
import { EXTENDED, MESSAGE_CPU_MS, TCP_SECONDS } from "../src/tcp-budget.js"
import routes from "../src/tcp-routes.json" with { type: "json" }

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
  const { edge } = hosting
  // Static docs assets must bypass the Worker directly so traffic doesn't burn invocations.
  expect(edge.assets.routes[0]).toBe("/*")
  expect(edge.assets.routes).toContain("!/_astro/*")
  expect(edge.assets.routes).toContain("!/tcp/*")
  for (const rule of edge.assets.routes) {
    expect(rule.startsWith("!/v1")).toBe(false)
    expect(rule.startsWith("!/f/")).toBe(false)
    expect(rule.startsWith("!/healthz")).toBe(false)
  }
  // A TCP message is charged the most CPU one invocation may burn.
  expect(edge.cpu_ms).toBe(MESSAGE_CPU_MS)
  expect(edge.limits).toEqual({
    SOURCE_LIMIT: { namespace: "41001", requests: 600, seconds: 60 },
    CREATE_LIMIT: { namespace: "41002", requests: 60, seconds: 60 },
  })
  expect(RELAY_PER_SECOND).toBe(1)
  const publish = readFileSync(
    new URL("../../../.github/workflows/publish.yml", import.meta.url),
    "utf8",
  )
  expect(publish).toContain(`then ${EXTENDED.seconds} else ${TCP_SECONDS} end`)
})

test("hosting keeps the existing fleet identities, archive and relay listeners", () => {
  const { edge } = hosting
  expect(edge.name).toBe("emulates")
  expect(edge.zone).toBe("emulates.dev")
  expect(edge.domains).toEqual(["emulates.dev", "www.emulates.dev", "fleet.emulates.dev"])
  expect(edge.wildcard).toBe(true)
  expect(edge.assets.binding).toBe("ASSETS")
  expect(edge.objects).toEqual({ FLEETS: "Fleet", BUDGET: "Budget" })
  expect(edge.storage).toEqual({ FLEET_ARCHIVE: "emulates-fleet-archive" })
  expect(edge.env).toMatchObject({
    FLEET_RETENTION_DAYS: "forever",
    ARCHIVE_MIN_BYTES: "1",
    TCP_ENABLED: "1",
  })
  expect(edge.revision_variable).toBe("HOSTED_REVISION")
  expect(edge.preserve).toEqual(["BUDGET_VERIFIER", "FLEET_SIGNING_KEY", "SPONSORS_WEBHOOK_SECRET"])
  expect(edge.gateway).toEqual({
    name: "emulates-tcp",
    hostname: routes.host,
    listeners: routes.listeners.map(({ port, starttls }) => ({ port, starttls })),
  })
})
