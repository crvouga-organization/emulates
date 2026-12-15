import { afterAll, beforeAll, expect, test } from "bun:test"
import { serve } from "@crvouga/emulates-service-postgres/wire"
import { createServer as resendServer } from "@crvouga/emulates-service-resend/server"
import { createServer as s3Server } from "@crvouga/emulates-service-s3/server"
import { createServer as twilioServer } from "@crvouga/emulates-service-twilio/server"
import type { Message } from "./inbox.js"

// The same app against local emulators. A hosted fleet differs only in the URLs and in reading
// the inbox through the fleet's admin route (inbox.ts).
const servers = {
  postgres: await serve({ port: 0 }),
  s3: await s3Server(),
  resend: await resendServer(),
  twilio: await twilioServer(),
}
let app: Awaited<ReturnType<typeof import("./app.js").createApp>>

beforeAll(async () => {
  // `resend` reads its base URL on import.
  process.env.RESEND_BASE_URL = servers.resend.url
  const { createApp } = await import("./app.js")
  app = await createApp({
    databaseUrl: servers.postgres.connectionString,
    s3Endpoint: servers.s3.url,
    twilioBaseUrl: servers.twilio.url,
  })
})

afterAll(async () => {
  await app.close()
  await Promise.all(Object.values(servers).map((server) => server.close()))
})

const inbox = async (service: "resend" | "twilio") =>
  (
    (await (await fetch(`${servers[service].url}/__admin/outbox`)).json()) as {
      messages: Message[]
    }
  ).messages

test("sign-up stores the user and avatar, emails a welcome and verifies the phone by SMS", async () => {
  const phone = "+15005550006"
  const id = await app.signUp("ada@example.com", phone)
  expect(await app.confirm(id, phone, "000000")).toBe(false)
  const code = (await inbox("twilio")).filter((m) => m.kind === "verify").at(-1)?.code
  expect(code).toBeString()
  expect(await app.confirm(id, phone, String(code))).toBe(true)
  expect(await app.user(id)).toEqual({
    email: "ada@example.com",
    phone,
    verified: true,
    avatarType: "image/svg+xml",
  })
  const [welcome] = await inbox("resend")
  expect(welcome).toMatchObject({ to: ["ada@example.com"], subject: "Welcome to the toy app" })
})
