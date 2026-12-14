// Only these numeric aggregates ever leave the control plane.
const fields = ["asOf", "donations", "recurring", "spent", "active", "reserve"] as const
type Totals = Partial<Record<(typeof fields)[number], number>>
export const month = (ms: number) => new Date(ms).toISOString().slice(0, 7)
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
export function report(input: Record<string, unknown>, now = Date.now()) {
  const updated = amount(input.updated)
  if (updated > now + 60000 || updated < now - 900000 || month(updated) !== month(now))
    throw Error("Stale refresh")
  const verified =
    input.verified && Object.keys(input.verified).length ? totals(input.verified, now) : {}
  const ceiling = amount(input.ceiling)
  const goal = amount(input.goal)
  const fixed = amount(input.fixed)
  const metered = amount(input.metered)
  const base = amount(input.base)
  const lag = amount(input.lag)
  const product = amount(input.product)
  let support:
    | { login: string; at: number; count: number; gifts: number; monthly: number }
    | undefined
  if (input.support) {
    const { login, at, count, gifts, monthly } = input.support as Record<string, unknown>
    if (
      typeof login !== "string" ||
      !/^[-a-zA-Z0-9]{1,39}$/.test(login) ||
      amount(at) > updated ||
      updated - amount(at) > 900000 ||
      month(amount(at)) !== month(updated)
    )
      throw Error("Invalid support estimate")
    support = {
      login,
      at: amount(at),
      count: amount(count),
      gifts: amount(gifts),
      monthly: amount(monthly),
    }
  }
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
  const percent = fraction >= 1 ? 0 : fraction >= 0.9 ? 10 : fraction >= 0.75 ? 25 : 100
  return {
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
    percent,
  }
}
