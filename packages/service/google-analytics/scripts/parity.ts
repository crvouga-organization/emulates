/**
 * Live parity: the same random walk against Google Analytics 4's real Measurement Protocol
 * debug endpoint and a fresh emulator, canonicalized and diffed.
 *
 * Credentials come from the environment (`.env.local` locally, repo secrets in the Parity
 * workflow):
 *
 *   GOOGLE_ANALYTICS_MEASUREMENT_ID   e.g. G-XXXXXXXXXX
 *   GOOGLE_ANALYTICS_API_SECRET       Measurement Protocol API secret for that data stream
 *
 * Only the read-only debug endpoint (`DebugMeasurementProtocol`) runs by default; `/g/collect`,
 * `/mp/collect`, and Google Ads conversion paths mutate reports and require `--include-unsafe`.
 */
import { CredentialError, createRedactor, loadCredentials } from "@crvouga/emulates-credentials"
import { parity } from "@crvouga/emulates-parity"
import { document, GoogleAnalyticsAPI } from "../src/index.js"

let credentials: Awaited<ReturnType<typeof loadCredentials>>
try {
  credentials = await loadCredentials(
    {
      provider: "google-analytics",
      fields: {
        GOOGLE_ANALYTICS_MEASUREMENT_ID: "GOOGLE_ANALYTICS_MEASUREMENT_ID",
        GOOGLE_ANALYTICS_API_SECRET: "GOOGLE_ANALYTICS_API_SECRET",
      },
    },
    { env: process.env },
  )
} catch (error) {
  if (error instanceof CredentialError) {
    console.error(`google-analytics parity: no sandbox credentials. ${error.message}`)
    process.exit(2)
  }
  throw error
}

const measurementId = credentials.values.GOOGLE_ANALYTICS_MEASUREMENT_ID ?? ""
const apiSecret = credentials.values.GOOGLE_ANALYTICS_API_SECRET ?? ""
const baseUrl = "https://www.google-analytics.com"

const withCredentials =
  (mid: string, secret: string, send: (request: Request) => Promise<Response>) =>
  async (request: Request): Promise<Response> => {
    const url = new URL(request.url)
    if (url.searchParams.has("measurement_id")) url.searchParams.set("measurement_id", mid)
    if (url.searchParams.has("api_secret")) url.searchParams.set("api_secret", secret)
    return send(new Request(url, request))
  }

const safe = ["DebugMeasurementProtocol"]
const includeUnsafe = process.argv.includes("--include-unsafe")

try {
  await parity({
    provider: "google-analytics",
    spec: document,
    env: process.env,
    includeUnsafe,
    only: includeUnsafe ? [...safe, "CollectMeasurementProtocol"] : safe,
    real: {
      baseUrl,
      allowedHosts: [new URL(baseUrl).host],
      fetch: withCredentials(measurementId, apiSecret, (request) => fetch(request)),
      minIntervalMs: 250,
    },
    mock: {
      create: () => {
        const api = new GoogleAnalyticsAPI()
        return {
          fetch: withCredentials("G-EMULATES01", "emulates_secret", (request) =>
            api.fetch(request),
          ),
        }
      },
    },
    redact: createRedactor([...credentials.secrets, measurementId, apiSecret]),
  })
} catch (error) {
  console.error(`\n${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
