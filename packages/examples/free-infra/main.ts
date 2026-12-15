/** Sign up one synthetic user on the fleet in .env.local (`bun run setup` writes it). */
import { createApp } from "./app.js"
import { hostedInbox } from "./inbox.js"

const need = (name: string) => {
  const value = process.env[name]
  if (!value) throw new Error(`Set ${name}. Run bun run setup first.`)
  return value
}
const inbox = hostedInbox(need("FLEET_ID"), need("FLEET_ADMIN_TOKEN"))
need("RESEND_BASE_URL")
const app = await createApp({
  databaseUrl: need("DATABASE_URL"),
  s3Endpoint: need("S3_ENDPOINT"),
  twilioBaseUrl: need("TWILIO_BASE_URL"),
})
try {
  const phone = "+15005550006"
  const id = await app.signUp(`user-${Date.now()}@example.com`, phone)
  // The fleet captured the SMS instead of sending it. Read the code the user would have typed.
  const sent = (await inbox("twilio")).filter((m) => m.kind === "verify" && m.to === phone)
  const code = sent.at(-1)?.code
  if (!code || !(await app.confirm(id, phone, code))) throw new Error("Verification failed")
  console.log(await app.user(id))
  const welcome = (await inbox("resend")).at(-1)
  console.log("Captured email:", welcome?.subject)
} finally {
  await app.close()
}
