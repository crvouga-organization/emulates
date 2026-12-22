/**
 * Live parity: generic embeds has no single public vendor host. Set `EMBEDS_API_URL`
 * in `.env.local` to compare against a live host serving matching embed paths; without it
 * this script exits 2.
 */
import { CredentialError, loadCredentials } from "@crvouga/emulates-credentials"
import { parity } from "@crvouga/emulates-parity"
import { document, EmbedsAPI } from "../src/index.js"

let credentials: Awaited<ReturnType<typeof loadCredentials>>
try {
  credentials = await loadCredentials(
    {
      provider: "embeds",
      fields: {
        EMBEDS_API_URL: "EMBEDS_API_URL",
      },
    },
    { env: process.env },
  )
} catch (error) {
  if (error instanceof CredentialError) {
    console.error(`embeds parity: no live target configured. ${error.message}`)
    process.exit(2)
  }
  throw error
}

const baseUrl = (credentials.values.EMBEDS_API_URL ?? "").replace(/\/$/, "")

try {
  await parity({
    provider: "embeds",
    spec: document,
    env: process.env,
    real: {
      baseUrl,
      allowedHosts: [new URL(baseUrl).host],
      minIntervalMs: 250,
    },
    mock: {
      create: () => new EmbedsAPI(),
    },
  })
} catch (error) {
  console.error(`\n${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
