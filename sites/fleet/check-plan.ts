import { verifyLimits } from "./limits.js"

// Application quotas run after the billable edge invocation. Never change shared
// account settings, even when the token also has write access.
const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env
if (!token || !account) throw new Error("Require CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID")
const response = await fetch(
  `https://api.cloudflare.com/client/v4/accounts/${account}/billing/spend-policies`,
  { headers: { authorization: `Bearer ${token}` }, redirect: "error" },
)
if (!response.ok)
  throw new Error(
    `Could not verify spend policies (HTTP ${response.status}). Check CLOUDFLARE_API_TOKEN Account Billing Read.`,
  )
verifyLimits(await response.json())
console.log("Verified existing Workers and Durable Objects spending limits.")
