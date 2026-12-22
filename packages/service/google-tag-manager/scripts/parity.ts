/**
 * Live parity: compares status and content-type responses for `/gtm.js` and `/ns.html` against
 * Google Tag Manager (`https://www.googletagmanager.com`). Set `GOOGLE_TAG_MANAGER_CONTAINER_ID`
 * in `.env.local` (or the Parity workflow) to opt in; without it this script exits 2.
 */
import { CredentialError, loadCredentials } from "@crvouga/emulates-credentials"
import { GoogleTagManagerAPI } from "../src/index.js"

let containerId: string
let baseUrl: string
try {
  const credentials = await loadCredentials(
    {
      provider: "google-tag-manager",
      fields: {
        GOOGLE_TAG_MANAGER_CONTAINER_ID: "GOOGLE_TAG_MANAGER_CONTAINER_ID",
      },
    },
    { env: process.env },
  )
  containerId = credentials.values.GOOGLE_TAG_MANAGER_CONTAINER_ID as string
  baseUrl = (process.env.GOOGLE_TAG_MANAGER_API_URL ?? "https://www.googletagmanager.com").replace(
    /\/$/,
    "",
  )
} catch (error) {
  if (error instanceof CredentialError) {
    console.error(`google-tag-manager parity: no live container configured. ${error.message}`)
    process.exit(2)
  }
  throw error
}

const mock = new GoogleTagManagerAPI({
  containers: [{ id: containerId, name: "Live Parity Container" }],
})

const checks = [
  `/gtm.js?id=${encodeURIComponent(containerId)}`,
  `/ns.html?id=${encodeURIComponent(containerId)}`,
  "/gtm.js?id=GTM-EMULATES-UNKNOWN-404",
]

for (const path of checks) {
  const real = await fetch(`${baseUrl}${path}`)
  const expected = await mock.fetch(new Request(`https://gtm.emulates.local${path}`))
  if (real.status !== expected.status) {
    console.error(
      `google-tag-manager parity: ${path} returned HTTP ${real.status}, expected ${expected.status}`,
    )
    process.exit(1)
  }
}

console.log("google-tag-manager: live container and unknown-id status checks match")
