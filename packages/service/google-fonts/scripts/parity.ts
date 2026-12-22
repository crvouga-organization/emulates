/**
 * Live parity: runs the same random walk against Google Fonts (`https://fonts.googleapis.com`)
 * and a fresh emulator instance. Set `GOOGLE_FONTS_API_URL=https://fonts.googleapis.com` in
 * `.env.local` (or the Parity workflow) to opt in; without it this script exits 2.
 */
import { CredentialError, loadCredentials } from "@crvouga/emulates-credentials"
import { parity } from "@crvouga/emulates-parity"
import { document, GoogleFontsAPI } from "../src/index.js"

let credentials: Awaited<ReturnType<typeof loadCredentials>>
try {
  credentials = await loadCredentials(
    {
      provider: "google-fonts",
      fields: {
        GOOGLE_FONTS_API_URL: "GOOGLE_FONTS_API_URL",
      },
    },
    { env: process.env },
  )
} catch (error) {
  if (error instanceof CredentialError) {
    console.error(`google-fonts parity: no live target configured. ${error.message}`)
    process.exit(2)
  }
  throw error
}

const baseUrl = (credentials.values.GOOGLE_FONTS_API_URL ?? "https://fonts.googleapis.com").replace(
  /\/$/,
  "",
)

try {
  await parity({
    provider: "google-fonts",
    spec: document,
    env: process.env,
    only: ["GetCss2", "GetCss"],
    real: {
      baseUrl,
      allowedHosts: [new URL(baseUrl).host],
      headers: () => ({
        "user-agent":
          "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      }),
      minIntervalMs: 250,
    },
    mock: {
      create: () => new GoogleFontsAPI(),
    },
  })
} catch (error) {
  console.error(`\n${error instanceof Error ? error.message : String(error)}`)
  process.exit(1)
}
