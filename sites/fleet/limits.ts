type Policy = {
  enabled: boolean
  action: string
  product_id: string
  threshold_cents: number
}

export function verifyLimits(document: unknown) {
  const { result, success } = document as { result: Policy[]; success: boolean }
  if (success !== true || !Array.isArray(result)) throw new Error("Spending limits unavailable")
  let cents = 0
  const missing: string[] = []
  for (const product of ["workers", "durable_objects"]) {
    const limit = result.find(
      (p) => p.enabled === true && p.product_id === product && p.action === "usage_block",
    )
    if (!limit || !Number.isSafeInteger(limit.threshold_cents) || limit.threshold_cents <= 0)
      missing.push(product === "workers" ? "Workers" : "Durable Objects")
    else cents += limit.threshold_cents
  }
  if (missing.length)
    throw new Error(
      `Missing enabled spending limit for ${missing.join(" and ")}. No account settings changed.`,
    )
  if (cents > 2000)
    throw new Error("Existing usage limits exceed $20 combined. No account settings changed.")
}
