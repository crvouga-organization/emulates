import { CredentialError, loadCredentials } from "@crvouga/emulates-credentials"

try {
  await loadCredentials(
    {
      provider: "vercel-ai-gateway",
      fields: { apiKey: "VERCEL_AI_GATEWAY_API_KEY" },
    },
    { env: process.env },
  )
} catch (err) {
  if (err instanceof CredentialError) {
    console.error(err.message)
    process.exit(2)
  }
  throw err
}

console.error(
  "vercel-ai-gateway parity: live billed inference is disabled by repository policy. Run bun test for local contract and consumer tests; no live oracle pass is claimed.",
)
process.exit(2)
