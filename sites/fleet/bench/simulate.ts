// One returning visit per daily developer, in addition to population turnover.
import { parseArgs } from "node:util"
import { EXTENDED, TCP_CALLS } from "../src/tcp-budget.js"
import { idleModel } from "./idle.js"

function quantity(value: string, unit = "", max = 1e9) {
  const raw = unit ? value.toLowerCase().slice(0, -unit.length) : value
  if (!value.toLowerCase().endsWith(unit) || !/^\d+(\.\d+)?$/.test(raw) || Number(raw) > max)
    throw Error(`Expected a nonnegative quantity up to ${max}${unit}`)
  return Number(raw)
}

export function simulate(args: string[]) {
  const string = { type: "string" } as const
  const { values: v } = parseArgs({
    args,
    strict: true,
    options: {
      environments: string,
      "daily-active": string,
      storage: string,
      retention: string,
      seconds: string,
      days: string,
      "local-percent": string,
      "changed-percent": string,
      "shared-gbs": string,
      "budget-cents": string,
      json: { type: "boolean" },
    },
  })
  const population = quantity(v.environments ?? "1000000")
  const daily = quantity(v["daily-active"] ?? "5000")
  const compressed = quantity(v.storage ?? "100kb", "kb", 5000) * 1000
  const lifetimeDays = quantity(v.retention ?? "45d", "d", 3650)
  const seconds = quantity(v.seconds ?? "2", "", 86400)
  const days = quantity(v.days ?? "30", "", 31)
  const local = quantity(v["local-percent"] ?? "0", "", 100) / 100
  const changed = quantity(v["changed-percent"] ?? "100", "", 100) / 100
  const shared = quantity(v["shared-gbs"] ?? "0")
  const budget = quantity(v["budget-cents"] ?? "2500")
  if (
    ![days, population, daily, lifetimeDays, budget].every(Number.isInteger) ||
    days < 28 ||
    !lifetimeDays ||
    !seconds
  )
    throw Error(
      "Use whole counts, cents and days, 28–31 days per month and positive lifetime and duration",
    )
  const revisits = daily * (1 - local)
  const replacements = population / lifetimeDays
  const offered = replacements + revisits
  const rates = {
    activations: EXTENDED.activations * 16,
    uploads: EXTENDED.uploads * 16,
    calls: TCP_CALLS * 16,
    sessionSeconds: EXTENDED.seconds * 16,
    duration: Math.max(0, 360000 - shared) / days,
  }
  // Preserve existing users first. Count all session seconds against the
  // active budget conservatively. No credit for skew, cache hits or retries.
  const maxVisits = Math.floor(
    Math.min(rates.calls, rates.sessionSeconds / seconds, rates.duration / (seconds * 0.128)),
  )
  const returning = Math.min(revisits, maxVisits)
  const activated = Math.min(replacements, rates.activations, maxVisits - returning)
  const uploads = returning * changed + activated
  const demand = idleModel({
    population,
    lifetimeDays,
    revisits: revisits * days,
    compressed,
    seconds,
    days,
    changed,
    shared,
  })
  const capacity = {
    activation: replacements / rates.activations,
    upload: (replacements + revisits * changed) / rates.uploads,
    calls: offered / rates.calls,
    time: (offered * seconds) / rates.sessionSeconds,
    duration: offered ? (offered * seconds * 0.128) / (rates.duration || Number.MIN_VALUE) : 0,
  }
  const first = Object.entries(capacity).sort((a, b) => b[1] - a[1])[0]?.[0]
  return {
    json: v.json,
    pricing: "2026-12 planning rates, announced R2 Standard",
    days,
    population,
    offeredPerDay: offered,
    admittedUpperBoundPerDay: activated + returning,
    localVisitsPerDay: daily * local,
    activationShortfallPerDay: replacements - activated,
    deferredUploadsPerDay: Math.max(0, uploads - rates.uploads),
    firstConstraint: first,
    rates,
    demand,
    headroomUSD: (budget - Math.round(demand.total * 100)) / 100,
    incrementalPerThousandDaily: daily
      ? Math.round(((demand.total - 9) * 100000) / daily) / 100
      : null,
    caveat:
      "Offered cost before throttling. Assumes balanced shards, extended policy, 16 KB metadata and one session per visit. Deferred archives can increase SQLite cost.",
  }
}

if (import.meta.main) {
  const { json, ...result } = simulate(process.argv.slice(2))
  if (json) console.log(JSON.stringify(result))
  else {
    console.log(
      `Estimated monthly demand $${result.demand.total.toFixed(2)} · budget headroom $${result.headroomUSD.toFixed(2)}`,
    )
    console.log(
      `Daily visits ${result.offeredPerDay.toFixed(1)}, admission upper bound ${result.admittedUpperBoundPerDay.toFixed(1)}, tightest quota ${result.firstConstraint}`,
    )
    console.table(result.demand.costs)
    console.log(result.caveat)
  }
}
