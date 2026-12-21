export const FLEETS_API = "https://fleet.emulates.dev/v1/fleets"

export type HostedFleet = {
  id: string
  adminToken: string
  retentionDays?: number
  urls: Record<string, string>
  /** Per-fleet sign-in and GitHub origins. */
  origins?: Record<string, string>
}

export const STRIPE_EXAMPLE = `import Stripe from "stripe"

const base = process.env.STRIPE_BASE_URL
if (!base) throw new Error("Set STRIPE_BASE_URL to your fleet's Stripe URL")

const stripe = new Stripe("sk_test_emulates", {
  httpClient: Stripe.createFetchHttpClient((url, init) => {
    const { pathname, search } = new URL(url)
    return fetch(base + pathname + search, init)
  }),
})

const customer = await stripe.customers.create({ email: "test@example.com" })
const saved = await stripe.customers.retrieve(customer.id)
console.log(saved.email)`

export const CI_EXAMPLE = `import Stripe from "stripe"

const api = "${FLEETS_API}"
const created = await fetch(api, { method: "POST" })
if (!created.ok) throw new Error("Fleet creation failed")
const { id, adminToken, urls } = await created.json()
const admin = { authorization: "Bearer " + adminToken }

try {
  const scope = { "x-emulates-namespace": "worker-1" }
  const stripe = new Stripe("sk_test_emulates", {
    httpClient: Stripe.createFetchHttpClient((url, init) => {
      const { pathname, search } = new URL(url)
      const headers = new Headers(init.headers)
      headers.set("x-emulates-namespace", scope["x-emulates-namespace"])
      return fetch(urls.stripe + pathname + search, { ...init, headers })
    }),
  })
  await stripe.customers.create({ email: "test@example.com" })
  const reset = await fetch(api + "/" + id + "/reset", {
    method: "POST",
    headers: { ...admin, ...scope },
  })
  if (!reset.ok) throw new Error("Reset failed")
  if ((await stripe.customers.list()).data.length) throw new Error("Expected empty namespace")
} finally {
  const deleted = await fetch(api + "/" + id, { method: "DELETE", headers: admin })
  if (!deleted.ok) throw new Error("Fleet cleanup failed")
}`

/** What a hosted fleet replaces, in the order a side project usually reaches for them. */
export const HOSTED_SERVICES = [
  { name: "postgres", title: "PostgreSQL", replaces: "Neon, Supabase, RDS, Railway Postgres" },
  { name: "s3", title: "S3", replaces: "AWS S3, Cloudflare R2, MinIO" },
  { name: "resend", title: "Resend", replaces: "Resend email" },
  { name: "twilio", title: "Twilio", replaces: "Twilio SMS, Verify and Lookup" },
  { name: "stripe", title: "Stripe", replaces: "Stripe test mode" },
  {
    name: "oauth",
    title: "Sign in with Google",
    replaces: "Google OAuth, any OpenID Connect provider",
  },
  { name: "github", title: "GitHub", replaces: "GitHub OAuth apps and REST API" },
  { name: "tmdb", title: "TMDB", replaces: "The Movie Database API" },
  { name: "youtube", title: "YouTube Data API", replaces: "YouTube search and video lookups" },
  { name: "slack", title: "Slack", replaces: "Slack Web API" },
  { name: "airtable", title: "Airtable", replaces: "Airtable bases" },
  { name: "expo-push", title: "Expo Push", replaces: "Expo push notifications" },
  { name: "turnstile", title: "Cloudflare Turnstile", replaces: "Turnstile siteverify" },
] as const

/** One row per service: what to set in the app, and what the hosted copy leaves out. */
export const SWAP_TABLE = [
  {
    service: "PostgreSQL",
    set: "DATABASE_URL = databaseUrl",
    notes: "Any Postgres driver or ORM, over verified TLS. Default namespace only.",
  },
  {
    service: "S3 or R2",
    set: "endpoint = urls.s3, forcePathStyle: true",
    notes:
      "Any access key. Send Buffer, Uint8Array, string, or aws-chunked bodies up to 256 KiB. Presigned URLs work with fixture/fixture.",
  },
  {
    service: "Resend",
    set: "RESEND_BASE_URL = urls.resend",
    notes: "Captured in the fleet's inbox. Never delivered.",
  },
  {
    service: "Twilio",
    set: "httpClient that rewrites https://<product>.twilio.com",
    notes: "SMS, Verify codes and Lookup, captured in the inbox. No status callbacks.",
  },
  {
    service: "Stripe",
    set: "httpClient that sends to urls.stripe",
    notes: "API calls only. No webhook delivery.",
  },
  {
    service: "Google sign-in or OpenID Connect",
    set: "issuer = origins.google or origins.oidc",
    notes: "Register the callback with the admin token. Test accounts only, no passwords.",
  },
  {
    service: "GitHub",
    set: "OAuth endpoints and API base URL = origins.github",
    notes:
      "Make one call on fleet.emulates.dev first to start the fleet. Sign-in tokens work on the REST API. Webhook deliveries recorded, never sent.",
  },
  {
    service: "TMDB and YouTube",
    set: "Base URL = urls.tmdb / urls.youtube, mock_tmdb_token / mock_youtube_key",
    notes: "One synthetic catalog; TMDB trailer keys resolve on YouTube. No real artwork.",
  },
  {
    service: "Slack, Airtable, Expo Push, Turnstile",
    set: "The SDK's base URL = urls.<service>",
    notes: "No outbound delivery, Socket Mode or interactive pages.",
  },
] as const

export const POSTGRES_EXAMPLE = `import pg from "pg"

// DATABASE_URL is the fleet's databaseUrl. It is a normal TLS connection string.
const db = new pg.Client({ connectionString: process.env.DATABASE_URL })
await db.connect()
await db.query("create table if not exists notes (id serial primary key, body text)")
await db.query("insert into notes (body) values ($1)", ["hello"])
console.log((await db.query("select * from notes")).rows)
await db.end()`

export const S3_EXAMPLE = `import { GetObjectCommand, PutObjectCommand, S3Client } from "@aws-sdk/client-s3"

// S3_ENDPOINT is the fleet's s3 URL. Any access key works.
const s3 = new S3Client({
  endpoint: process.env.S3_ENDPOINT,
  region: "us-east-1",
  forcePathStyle: true,
  credentials: { accessKeyId: "fixture", secretAccessKey: "fixture" },
})

await s3.send(new PutObjectCommand({ Bucket: "uploads", Key: "hello.txt", Body: "hi" }))
const object = await s3.send(new GetObjectCommand({ Bucket: "uploads", Key: "hello.txt" }))
console.log(await object.Body.transformToString())`

export const RESEND_EXAMPLE = `// Run with RESEND_BASE_URL set to the fleet's resend URL. The SDK reads it on import.
import { Resend } from "resend"

const resend = new Resend("re_test")
const { data, error } = await resend.emails.send({
  from: "App <app@example.com>",
  to: "user@example.com",
  subject: "Your sign-in link",
  html: "<a href='https://example.com/magic'>Sign in</a>",
})
console.log(error ?? data.id)`

export const TWILIO_EXAMPLE = `import twilio from "twilio"

// TWILIO_BASE_URL is the fleet's twilio URL.
const base = process.env.TWILIO_BASE_URL

// https://verify.twilio.com/v2/... becomes <fleet twilio URL>/verify/v2/...
class FleetClient extends twilio.RequestClient {
  request(opts) {
    const uri = opts.uri.replace(/^https:\\/\\/(\\w+)\\.twilio\\.com/, \`\${base}/$1\`)
    return super.request({ ...opts, uri })
  }
}

const client = twilio("AC00000000000000000000000000000000", "fixture-token", {
  httpClient: new FleetClient(),
})
await client.messages.create({ to: "+15005550006", from: "+15005550001", body: "Hello" })
const service = await client.verify.v2.services.create({ friendlyName: "My app" })
await client.verify.v2.services(service.sid).verifications.create({ to: "+15005550006", channel: "sms" })`

export const INBOX_EXAMPLE = `// Read what the app sent. Only the fleet's admin token can.
const read = async (service) => {
  const response = await fetch(\`${FLEETS_API}/\${id}/admin/\${service}/outbox\`, {
    headers: { authorization: "Bearer " + adminToken },
  })
  if (!response.ok) throw new Error("Inbox unavailable")
  return (await response.json()).messages
}

const [email] = await read("resend")
console.log(email.subject, email.to)
const code = (await read("twilio")).find((m) => m.kind === "verify")?.code
console.log("Verification code", code)`

export type InboxMessage = {
  id: string
  channel: "email" | "sms"
  from: string
  to: string
  title: string
  body: string
  code?: string
  at: string
}

const rows = (value: unknown): Record<string, unknown>[] => {
  const messages = (value as { messages?: unknown } | null)?.messages
  return Array.isArray(messages)
    ? messages.filter((m): m is Record<string, unknown> => !!m && typeof m === "object")
    : []
}
const text = (value: unknown) => (typeof value === "string" ? value : "")
const list = (value: unknown) =>
  Array.isArray(value) ? value.filter((v) => typeof v === "string").join(", ") : text(value)

/** Both outboxes as one list, newest first. */
export function inboxMessages(resend: unknown, twilio: unknown): InboxMessage[] {
  const emails = rows(resend).map((m): InboxMessage => {
    const plain = text(m.text) || text(m.html).replace(/<[^>]*>/g, " ")
    return {
      id: text(m.id),
      channel: "email",
      from: text(m.from),
      to: list(m.to),
      title: text(m.subject) || "(no subject)",
      body: plain.replace(/\s+/g, " ").trim(),
      at: text(m.createdAt),
    }
  })
  const texts = rows(twilio).map((m): InboxMessage => {
    const code = text(m.code)
    return {
      id: text(m.id) || text(m.sid),
      channel: "sms",
      from: text(m.from) || (m.kind === "verify" ? "Verify" : "Twilio"),
      to: text(m.to),
      title: m.kind === "verify" ? "Verification code" : "Text message",
      body: text(m.body),
      ...(code ? { code } : {}),
      at: text(m.createdAt),
    }
  })
  return [...emails, ...texts].sort((a, b) => b.at.localeCompare(a.at))
}
