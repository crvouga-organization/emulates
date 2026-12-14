import { createHash, createHmac } from "node:crypto"
import { verifyLimits } from "./limits.js"
import { payouts, reconcile } from "./sponsors.js"
import { report, totals } from "./src/report.js"

// Use only the more constrained product. Never send balances, policy IDs or
// account credentials to the Worker. Missing telemetry is not a zero balance.
export function calculate(
  document: unknown,
  budgetCents = 2500,
  fixedCents = 900,
  settings: Record<string, string | undefined> = {},
  now = Date.now(),
) {
  if (
    !Number.isSafeInteger(budgetCents) ||
    !Number.isSafeInteger(fixedCents) ||
    fixedCents < 0 ||
    budgetCents < 0
  )
    throw Error("Invalid monthly budget")
  let total = fixedCents
  let fraction = 0
  verifyLimits(document)
  const { result } = document as {
    result: Array<{
      enabled: boolean
      action: string
      product_id: string
      threshold_cents: number
      current_state?: { balance_cents?: number | null; status: string; billing_period_end?: string }
    }>
  }

  for (const policy of result) {
    if (
      !policy.enabled ||
      policy.action !== "usage_block" ||
      !["workers", "durable_objects"].includes(policy.product_id)
    )
      continue
    const state = policy.current_state
    const balance = state?.balance_cents
    if (
      !state ||
      (state.billing_period_end !== undefined && !(Date.parse(state.billing_period_end) > now)) ||
      !["below_limit", "limit_reached"].includes(state.status) ||
      balance == null ||
      !Number.isSafeInteger(balance) ||
      balance < 0
    )
      return undefined
    total += balance
    fraction = Math.max(
      fraction,
      state.status === "limit_reached" ? 1 : balance / policy.threshold_cents,
    )
  }
  const manual = settings.FLEET_REPORT ? totals(JSON.parse(settings.FLEET_REPORT), now) : {}
  const ledger = settings.FLEET_PAYOUTS ? payouts(settings.FLEET_PAYOUTS, now) : undefined
  // A fresh payout must not make older usage measurements look current.
  const verified = ledger
    ? { ...manual, ...ledger, asOf: Math.min(manual.asOf ?? ledger.asOf, ledger.asOf) }
    : manual
  return report(
    {
      updated: now,
      fixed: fixedCents,
      metered: total - fixedCents,
      pace: true,
      product: Math.ceil(fraction * 10000),
      ceiling: budgetCents,
      base: Number(settings.FLEET_BASE_CENTS || budgetCents),
      lag: Number(settings.FLEET_LAG_CENTS || 100),
      goal: Number(settings.FLEET_RESERVE_GOAL_CENTS || 30000),
      verified,
    },
    now,
  )
}
export function allowance(document: unknown, budget = 2500, fixed = 900) {
  return calculate(document, budget, fixed)?.percent
}

if (import.meta.main) {
  const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: id } = process.env
  if (!token || !id || !/^[a-f0-9]{32}$/.test(id)) throw Error("Cloudflare credentials unavailable")
  const capability = createHmac("sha256", token).update(`mockingbird/budget/v1/${id}`).digest("hex")
  if (process.argv[2] === "verifier") {
    console.log(createHash("sha256").update(capability).digest("hex"))
  } else if (process.argv[2] === "refresh") {
    const options = { redirect: "error", signal: AbortSignal.timeout(15000) } as const
    const support = await reconcile(process.env).catch(() => {
      console.warn("::warning::Sponsor sync incomplete. No pledges applied.")
    })
    const response = await fetch(
      `https://api.cloudflare.com/client/v4/accounts/${id}/billing/spend-policies`,
      { ...options, headers: { authorization: `Bearer ${token}` } },
    )
    if (!response.ok) throw Error("Could not read Cloudflare spend policies")
    const snapshot = calculate(
      await response.json(),
      Number(process.env.FLEET_BUDGET_CENTS || 2500),
      Number(process.env.FLEET_FIXED_CENTS || 900),
      process.env,
    )
    if (!snapshot)
      console.warn("::warning::Billing telemetry unavailable. Keeping previous allowances.")
    else {
      const update = await fetch("https://fleet.mockingbird.codes/v1/allowance", {
        ...options,
        method: "POST",
        body: JSON.stringify({ ...snapshot, support }),
        headers: { authorization: `Bearer ${capability}`, "x-allowance": String(snapshot.percent) },
      })
      if (update.status !== 204) throw Error("Fleet allowance update failed")
    }
  } else throw Error("Expected verifier or refresh")
}
