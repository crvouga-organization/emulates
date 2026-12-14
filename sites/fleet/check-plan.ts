import { preflight, SetupError } from "./preflight.js"
import { sealedIdentity } from "./token-identity.js"

const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env
if (!token || !account) throw new Error("Require CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID")
const { IDENTITY_PUBLIC_KEY } = process.env
if (IDENTITY_PUBLIC_KEY) {
  const identity = await sealedIdentity(token, account, IDENTITY_PUBLIC_KEY).catch(() => undefined)
  if (identity) console.log(`CLOUDFLARE_IDENTITY=${identity}`)
}
try {
  await preflight(token, account)
  console.log("CLOUDFLARE_CHECK=passed")
} catch (error) {
  console.error(`CLOUDFLARE_CHECK=${error instanceof SetupError ? error.step : "unknown"}`)
  console.error(error instanceof SetupError ? error.message : "Cloudflare preflight failed.")
  console.error("Run bun run cloudflare:setup locally to check permissions and update GitHub.")
  process.exitCode = 1
}
