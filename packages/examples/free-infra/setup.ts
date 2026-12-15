/** Create a free fleet and write its URLs to .env.local, which Bun loads on the next run. */
import { existsSync, writeFileSync } from "node:fs"

const file = new URL(".env.local", import.meta.url)
if (existsSync(file) && !process.argv.includes("--force"))
  throw new Error(".env.local exists. Pass --force to replace it with a new fleet.")
const created = await fetch("https://fleet.emulates.dev/v1/fleets", { method: "POST" })
if (!created.ok) throw new Error(`Fleet creation failed: ${created.status}`)
const fleet = (await created.json()) as {
  id: string
  adminToken: string
  databaseUrl?: string
  urls: Record<string, string>
}
if (!fleet.databaseUrl || !fleet.urls.s3 || !fleet.urls.resend || !fleet.urls.twilio)
  throw new Error("This fleet lacks PostgreSQL, S3, Resend or Twilio. Try again later.")
const lines = {
  FLEET_ID: fleet.id,
  FLEET_ADMIN_TOKEN: fleet.adminToken,
  DATABASE_URL: fleet.databaseUrl,
  S3_ENDPOINT: fleet.urls.s3,
  RESEND_BASE_URL: fleet.urls.resend,
  TWILIO_BASE_URL: fleet.urls.twilio,
}
writeFileSync(
  file,
  `${Object.entries(lines)
    .map(([key, value]) => `${key}=${value}`)
    .join("\n")}\n`,
  { mode: 0o600 },
)
console.log("Wrote .env.local. Keep it private: anyone with these values can use the fleet.")
