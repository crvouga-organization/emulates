import { createHash, createHmac } from "node:crypto"
import { verifyLimits } from "./limits.js"
import { payouts, reconcile } from "./sponsors.js"
import { billingStatus, report, totals } from "./src/report.js"

type Policy = {
  id: string
  enabled: boolean
  action: string
  product_id: string
  threshold_cents: number
  current_state?: {
    balance_cents?: number | null
    status: string
    billing_period_end?: string | null
    billing_period_start?: string | null
  }
}

function isBlock(policy: Policy) {
  return (
    policy.enabled === true &&
    policy.action === "usage_block" &&
    ["workers", "durable_objects"].includes(policy.product_id)
  )
}

function measurement(policy: Policy, now: number) {
  const state = policy.current_state
  const balance = state?.balance_cents
  if (
    !state ||
    (state.billing_period_start != null && !(Date.parse(state.billing_period_start) <= now)) ||
    (state.billing_period_end != null && !(Date.parse(state.billing_period_end) > now)) ||
    !["below_limit", "limit_reached"].includes(state.status) ||
    balance == null ||
    !Number.isSafeInteger(balance) ||
    balance < 0
  )
    return
  return { balance, status: state.status }
}

function reason(policy: Policy, now: number) {
  if (measurement(policy, now)) return "available"
  if (!policy.current_state) return "missing_state"
  const { status } = policy.current_state
  return status === "no_current_period" || status === "unavailable" ? status : "invalid_measurement"
}

export function outage(policies: Policy[], ceiling: number, fixed: number, checked: number) {
  const state = (product: string) =>
    policies
      .filter((p) => p.product_id === product)
      .map((p) => reason(p, checked))
      .find((value) => value !== "available") ?? "available"
  return billingStatus(
    {
      checked,
      fixed,
      ceiling,
      workers: state("workers"),
      durable_objects: state("durable_objects"),
    },
    checked,
  )
}

// List can omit current_state. Retry only the affected blocks on the detail
// endpoint and never mix a changed policy with the previous configuration.
export async function readPolicies(
  get: (path: string) => Promise<unknown>,
  now = Date.now(),
  warn = console.warn,
) {
  const document = await get("")
  verifyLimits(document)
  const { result } = document as { result: Policy[] }
  const policies = await Promise.all(
    result.filter(isBlock).map(async (policy) => {
      if (measurement(policy, now)) return policy
      if (!/^[a-f0-9-]{36}$/i.test(policy.id)) throw Error("Invalid spend policy ID")
      const detail = (await get(`/${policy.id}`)) as { success: boolean; result: Policy }
      const next = detail.result
      if (
        detail.success !== true ||
        !next ||
        next.id !== policy.id ||
        next.product_id !== policy.product_id ||
        next.threshold_cents !== policy.threshold_cents ||
        !isBlock(next)
      )
        throw Error("Cloudflare spend policy changed during refresh")
      if (!measurement(next, now)) {
        warn(
          `::warning::Cloudflare ${policy.product_id} billing: ${reason(next, now)}. Keeping previous allowances.`,
        )
      }
      return next
    }),
  )
  return { success: true, result: policies }
}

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
  const { result } = document as { result: Policy[] }

  for (const policy of result) {
    if (!isBlock(policy)) continue
    const state = measurement(policy, now)
    if (!state) return undefined
    const balance = state.balance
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

// A standing admission cap. Null clears it. Undefined means the caller did not set one.
// It cannot select a level outside the existing pressure tiers.
export function usageCap(raw: string | undefined) {
  if (raw === undefined || raw === "") return
  if (raw === "clear") return null
  const value = Number(raw)
  if (![0, 10, 25, 50, 100].includes(value)) throw Error("Invalid usage cap")
  return value
}

async function publishUsage(capability: string, usage: number | null) {
  const update = await fetch("https://fleet.emulates.dev/v1/allowance", {
    redirect: "error",
    signal: AbortSignal.timeout(15000),
    method: "POST",
    body: JSON.stringify({ usage }),
    headers: {
      authorization: `Bearer ${capability}`,
      "x-allowance": usage === null ? "clear" : String(usage),
    },
  })
  if (update.status !== 204) throw Error("Fleet usage update failed")
}

if (import.meta.main) {
  const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: id } = process.env
  if (!token || !id || !/^[a-f0-9]{32}$/.test(id)) throw Error("Cloudflare credentials unavailable")
  const capability = createHmac("sha256", token).update(`emulates/budget/v1/${id}`).digest("hex")
  if (process.argv[2] === "verifier") {
    console.log(createHash("sha256").update(capability).digest("hex"))
  } else if (process.argv[2] === "refresh" || process.argv[2] === "check") {
    const options = () => ({ redirect: "error", signal: AbortSignal.timeout(15000) }) as const
    const check = process.argv[2] === "check"
    const support = check
      ? undefined
      : await reconcile(process.env).catch(() => {
          console.warn("::warning::Sponsor sync incomplete. No pledges applied.")
        })
    const policies = await readPolicies(async (path) => {
      const response = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${id}/billing/spend-policies${path}`,
        { ...options(), headers: { authorization: `Bearer ${token}` } },
      )
      if (!response.ok) throw Error(`Cloudflare spend policy read failed (HTTP ${response.status})`)
      return response.json()
    })
    const ceiling = Number(process.env.FLEET_BUDGET_CENTS || 2500)
    const fixed = Number(process.env.FLEET_FIXED_CENTS || 900)
    const now = Date.now()
    const snapshot = calculate(policies, ceiling, fixed, process.env, now)
    if (check) {
      if (snapshot) console.log("[PASS] Both Cloudflare balances are available.")
      const buckets = await fetch(
        `https://api.cloudflare.com/client/v4/accounts/${id}/r2/buckets`,
        {
          ...options(),
          headers: { authorization: `Bearer ${token}` },
        },
      )
      await buckets.body?.cancel()
      if (buckets.ok)
        console.log("[PASS] R2 bucket list accessible. Confirm R2 Edit before first deploy.")
      else
        console.warn(
          `::warning::R2 bucket list HTTP ${buckets.status}. Check R2 enablement and Workers R2 Storage Edit.`,
        )
    } else {
      const body = snapshot
        ? { ...snapshot, support }
        : outage(policies.result, ceiling, fixed, now)
      const update = await fetch("https://fleet.emulates.dev/v1/allowance", {
        ...options(),
        method: "POST",
        body: JSON.stringify(body),
        headers: {
          authorization: `Bearer ${capability}`,
          "x-allowance": String(snapshot?.percent ?? "unavailable"),
        },
      })
      if (update.status !== 204) throw Error("Fleet allowance update failed")
      const cap = usageCap(process.env.FLEET_USAGE)
      if (cap !== undefined) await publishUsage(capability, cap)
    }
  } else if (process.argv[2] === "usage") {
    const cap = usageCap(process.argv[3])
    if (cap === undefined) throw Error("Expected 0, 10, 25, 50, 100, or clear")
    await publishUsage(capability, cap)
  } else throw Error("Expected verifier, check, refresh, or usage")
}
