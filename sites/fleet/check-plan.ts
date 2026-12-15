import type { Limits } from "./limits.js"
import { preflight, SetupError } from "./preflight.js"
import { sealedIdentity } from "./token-identity.js"

const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env
if (!token || !account) throw new Error("Require CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID")
const { IDENTITY_PUBLIC_KEY } = process.env
let limits: Limits | undefined
try {
  await preflight(
    token,
    account,
    fetch,
    console.log,
    (values) => {
      limits = values
    },
    process.env.ALLOW_FIRST_DEPLOY === "1",
  )
  console.log("CLOUDFLARE_CHECK=passed")
} catch (error) {
  console.error(`CLOUDFLARE_CHECK=${error instanceof SetupError ? error.step : "unknown"}`)
  console.error(error instanceof SetupError ? error.message : "Cloudflare preflight failed.")
  console.error("Run bun run cloudflare:setup locally to check permissions and update GitHub.")
  process.exitCode = 1
}
if (IDENTITY_PUBLIC_KEY) {
  const identity = await sealedIdentity(token, account, IDENTITY_PUBLIC_KEY, fetch, limits).catch(
    () => undefined,
  )
  if (identity) console.log(`CLOUDFLARE_IDENTITY=${identity}`)
}
