// Only these numeric aggregates ever leave the control plane.
const fields = [
  "asOf",
  "donations",
  "recurring",
  "spent",
  "active",
  "reserve",
  "gbSeconds",
] as const
type Totals = Partial<Record<(typeof fields)[number], number>>
export const month = (ms: number) => new Date(ms).toISOString().slice(0, 7)
// Public sponsor wall. Private sponsorships stay in the totals and are never named.
export const PUBLIC_SPONSORS = 24
export const sponsorLogin = (value: string) =>
  /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(value)
type PublicSponsor = { login: string; monthly: number; gift?: true }
function sponsors(value: unknown) {
  if (value === undefined) return
  if (!Array.isArray(value) || value.length > PUBLIC_SPONSORS)
    throw Error("Invalid support estimate")
  const seen = new Set<string>()
  return value.map((item) => {
    if (!item || typeof item !== "object") throw Error("Invalid support estimate")
    const row = item as Record<string, unknown>
    const { login } = row
    if (typeof login !== "string" || !sponsorLogin(login) || seen.has(login.toLowerCase()))
      throw Error("Invalid support estimate")
    seen.add(login.toLowerCase())
    if (row.gift !== undefined && row.gift !== true) throw Error("Invalid support estimate")
    const sponsor: PublicSponsor = { login, monthly: amount(row.monthly) }
    if (row.gift === true) sponsor.gift = true
    return sponsor
  })
}
function amount(value: unknown) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
    throw Error("Invalid aggregate")
  return value
}
export function totals(value: unknown, now: number): Totals {
  if (!value || typeof value !== "object") throw Error("Expected aggregate report")
  const data: Totals = {}
  for (const key of fields)
    if (Object.hasOwn(value, key)) data[key] = amount((value as Totals)[key])
  if (!data.asOf || data.asOf > now) throw Error("Invalid reporting time")
  return month(data.asOf) === month(now) ? data : {}
}
function refreshTime(value: unknown, now: number) {
  const updated = amount(value)
  if (updated > now + 60000 || updated < now - 900000 || month(updated) !== month(now))
    throw Error("Stale refresh")
  return updated
}

function supportEstimate(input: Record<string, unknown>, updated: number) {
  let support:
    | {
        login: string
        at: number
        count: number
        gifts: number
        monthly: number
        sponsors?: PublicSponsor[]
      }
    | undefined
  if (input.support) {
    const raw = input.support as Record<string, unknown>
    const { login, at, count, gifts, monthly } = raw
    if (
      typeof login !== "string" ||
      !sponsorLogin(login) ||
      amount(at) > updated ||
      updated - amount(at) > 900000 ||
      month(amount(at)) !== month(updated)
    )
      throw Error("Invalid support estimate")
    const people = sponsors(raw.sponsors)
    support = {
      login,
      at: amount(at),
      count: amount(count),
      gifts: amount(gifts),
      monthly: amount(monthly),
      ...(people ? { sponsors: people } : {}),
    }
  }
  return support
}

// A provider outage has its own clock. It cannot refresh a spend estimate
// or change admissions. Only allow known reasons through to the public API.
export function billingStatus(input: Record<string, unknown>, now = Date.now()) {
  function status(value: unknown) {
    if (
      value === "available" ||
      value === "no_current_period" ||
      value === "unavailable" ||
      value === "missing_state" ||
      value === "invalid_measurement"
    )
      return value
    throw Error("Invalid billing status")
  }
  const checked = refreshTime(input.checked, now)
  const support = supportEstimate(input, checked)
  return {
    checked,
    ...(support ? { support } : {}),
    workers: status(input.workers),
    durable_objects: status(input.durable_objects),
    fixed: amount(input.fixed),
    ceiling: amount(input.ceiling),
  }
}

export function report(input: Record<string, unknown>, now = Date.now()) {
  const updated = refreshTime(input.updated, now)
  const verified =
    input.verified && Object.keys(input.verified).length ? totals(input.verified, now) : {}
  const ceiling = amount(input.ceiling)
  const goal = amount(input.goal)
  const fixed = amount(input.fixed)
  const metered = amount(input.metered)
  const base = amount(input.base)
  const lag = amount(input.lag)
  const product = amount(input.product)
  const support = supportEstimate(input, updated)
  // Count recurring receipts once, only if explicitly funding from receipts.
  const estimate = Math.max(fixed + metered, verified.spent ?? 0)
  const recurring = Math.min(verified.recurring ?? 0, verified.donations ?? 0)
  const funded = estimate > 0 && (verified.reserve ?? 0) >= Math.max(goal, 12 * estimate)
  const allocation = Math.floor(recurring * (funded ? 1 : 0.75))
  const budget = Math.min(ceiling, base + allocation)
  const toReserve =
    verified.donations === undefined
      ? undefined
      : verified.donations - Math.min(allocation, Math.max(0, budget - base))
  const fraction = Math.max(product / 10000, budget ? (estimate + lag) / budget : 1)
  const date = new Date(updated)
  const start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1)
  const end = Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 1)
  const daysLeft = Math.max(1, Math.ceil((end - updated) / 86400000))
  const dailyCents = Math.floor(Math.max(0, budget - estimate - lag) / daysLeft)
  // Project only month-to-date variable charges. Never extrapolate the
  // subscription, a one-time invoice or a partial first day to a whole month.
  const pace = input.pace === true
  const elapsed = Math.max(86400000, updated - start)
  const projected = fixed + Math.ceil((metered * (end - start)) / elapsed)
  // The first duration overage purchases another full million GB-s.
  // Keep a 10% safety margin for account activity and reporting delay.
  const duration = verified.gbSeconds
  // Pace against time elapsed at measurement, so replaying an old usage
  // sample cannot loosen its restriction later in the same UTC month.
  const measured = Math.max(86400000, Math.min(updated, verified.asOf ?? updated) - start)
  const durationLeft = duration === undefined ? undefined : Math.max(0, 360000 - duration)
  const durationPerDay =
    durationLeft === undefined ? undefined : Math.floor(durationLeft / daysLeft)
  const durationPressure =
    duration === undefined
      ? 100
      : duration >= 360000
        ? 0
        : duration >= 340000
          ? 10
          : duration >= 320000
            ? 25
            : duration * (end - start) > 360000 * measured
              ? 50
              : 100
  const overPace = pace && projected + lag > budget
  const spending =
    fraction >= 1 ? 0 : fraction >= 0.9 ? 10 : fraction >= 0.75 ? 25 : overPace ? 50 : 100
  return {
    pace,
    projected,
    dailyCents,
    daysLeft,
    updated,
    support,
    toReserve,
    verified,
    ceiling,
    goal,
    fixed,
    metered,
    base,
    lag,
    product,
    budget,
    estimate,
    durationPerDay,
    percent: Math.min(spending, durationPressure),
  }
}

// A webhook can signal a privacy change. Suppress the old snapshot until CI
// reconciles it, including when an operator switches or removes the recipient.
export const INVALIDATION_WINDOW = 60000
export function publicSupport(
  snapshot: { support?: ReturnType<typeof report>["support"]; dirty?: number; sampled: number },
  login?: string,
) {
  const { support, dirty, sampled } = snapshot
  if (
    !login ||
    !sponsorLogin(login) ||
    !support ||
    support.login.toLowerCase() !== login.toLowerCase() ||
    // A later event in the coalescing window may have arrived after the refresh.
    (dirty !== undefined && dirty + INVALIDATION_WINDOW >= support.at) ||
    sampled - support.at > 26 * 3600000 ||
    month(sampled) !== month(support.at)
  )
    return
  return support
}
