import { preflight, SetupError } from "./preflight.js"

const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = process.env
if (!token || !account) throw new Error("Require CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID")
try {
  await preflight(token, account)
  console.log("CLOUDFLARE_CHECK=passed")
} catch (error) {
  console.error(`CLOUDFLARE_CHECK=${error instanceof SetupError ? error.step : "unknown"}`)
  console.error(error instanceof SetupError ? error.message : "Cloudflare preflight failed.")
  console.error("Run bun run cloudflare:setup locally to check permissions and update GitHub.")
  process.exitCode = 1
}
