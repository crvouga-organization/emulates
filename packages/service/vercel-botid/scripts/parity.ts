import { CredentialError, loadCredentials } from "@crvouga/emulates-credentials"
import { VercelBotIdAPI } from "../src/index.js"

let oidcToken: string
let baseUrl: string
try {
  const credentials = await loadCredentials(
    {
      provider: "vercel-botid",
      fields: {
        oidcToken: "VERCEL_BOTID_OIDC_TOKEN",
        baseUrl: "VERCEL_BOTID_BASE_URL",
      },
    },
    { env: process.env },
  )
  oidcToken = credentials.values.oidcToken as string
  baseUrl = (credentials.values.baseUrl as string).replace(/\/+$/, "")
} catch (error) {
  if (error instanceof CredentialError) {
    console.error(
      "vercel-botid: missing VERCEL_BOTID_OIDC_TOKEN or VERCEL_BOTID_BASE_URL (BotID has no public sandbox; live parity requires a deployed Vercel project)",
    )
    process.exit(2)
  }
  throw error
}

const mock = new VercelBotIdAPI()
const init = {
  method: "POST",
  headers: {
    "content-type": "application/json",
    "x-vercel-oidc-token": oidcToken,
  },
  body: JSON.stringify({
    method: "POST",
    path: "/api/parity-probe",
    checkLevel: "basic",
  }),
}

const real = await fetch(`${baseUrl}/v1/is-bot?v=3`, init)
const expected = await mock.fetch(new Request("https://botid.test/v1/is-bot?v=3", init))

if (real.status !== expected.status) {
  console.error(`vercel-botid: status mismatch (live=${real.status}, mock=${expected.status})`)
  process.exit(1)
}

const realBody = (await real.json()) as Record<string, unknown>
const expectedBody = (await expected.json()) as Record<string, unknown>

if (
  typeof realBody.isBot !== "boolean" ||
  typeof realBody.isVerifiedBot !== "boolean" ||
  typeof expectedBody.isBot !== "boolean"
) {
  console.error("vercel-botid: response shape mismatch on POST /v1/is-bot?v=3")
  process.exit(1)
}

console.log("vercel-botid: live check status and boolean verdict fields match")
