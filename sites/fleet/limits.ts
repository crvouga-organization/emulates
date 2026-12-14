type Policy = {
  enabled: boolean
  action: string
  product_id: string
  threshold_cents: number
}

export type Limits = { workers: number; durable_objects: number }

export function verifyLimits(document: unknown, report?: (limits: Limits) => void) {
  const { result, success } = document as { result: Policy[]; success: boolean }
  if (success !== true || !Array.isArray(result)) throw new Error("Spending limits unavailable")
  const limits = { workers: 0, durable_objects: 0 }
  const missing: string[] = []
  for (const product of ["workers", "durable_objects"] as const) {
    const limit = result.find(
      (p) => p.enabled === true && p.product_id === product && p.action === "usage_block",
    )
    if (!limit || !Number.isSafeInteger(limit.threshold_cents) || limit.threshold_cents <= 0)
      missing.push(product === "workers" ? "Workers" : "Durable Objects")
    else limits[product] = limit.threshold_cents
  }
  if (missing.length)
    throw new Error(
      `Missing enabled spending limit for ${missing.join(" and ")}. No account settings changed.`,
    )
  report?.(limits)
  if (limits.workers + limits.durable_objects > 2000)
    throw new Error("Existing usage limits exceed $20 combined. No account settings changed.")
}
