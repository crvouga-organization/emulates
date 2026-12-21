export const FLEETS_API = "https://fleet.emulates.dev/v1/fleets"

export type HostedFleet = {
  id: string
  adminToken: string
  retentionDays?: number
  urls: Record<string, string>
  /** PostgreSQL connection string. */
  databaseUrl?: string
  /** Per-fleet sign-in and GitHub origins. */
  origins?: Record<string, string>
}

/**
 * The fleet as `.env` lines, under the names the free infra guide uses. A service with no
 * variable of its own takes `<SERVICE>_BASE_URL`; a sign-in origin is an issuer.
 */
export function fleetEnv(fleet: HostedFleet): string {
  const { postgres: _postgres, ...urls } = fleet.urls
  const name = (service: string) => service.toUpperCase().replaceAll("-", "_")
  return Object.entries({
    EMULATES_FLEET_ID: fleet.id,
    EMULATES_ADMIN_TOKEN: fleet.adminToken,
    ...(fleet.databaseUrl ? { DATABASE_URL: fleet.databaseUrl } : {}),
    ...Object.fromEntries(
      Object.entries(urls).map(([service, url]) => [
        service === "s3" ? "S3_ENDPOINT" : `${name(service)}_BASE_URL`,
        url,
      ]),
    ),
    ...Object.fromEntries(
      Object.entries(fleet.origins ?? {}).map(([provider, url]) => [
        provider === "github" ? "GITHUB_BASE_URL" : `${name(provider)}_ISSUER`,
        url,
      ]),
    ),
  })
    .map(([key, value]) => `${key}=${value}\n`)
    .join("")
}

/** One row per hosted service: what to set in the app, and where the guide covers it. */
export const SWAP_TABLE = [
  { service: "PostgreSQL", set: "DATABASE_URL = databaseUrl", guide: "postgresql" },
  { service: "S3 or R2", set: "endpoint = urls.s3, forcePathStyle: true", guide: "s3-and-r2" },
  { service: "Resend", set: "RESEND_BASE_URL = urls.resend", guide: "resend" },
  { service: "Twilio", set: "httpClient that sends to urls.twilio", guide: "twilio" },
  { service: "Stripe", set: "httpClient that sends to urls.stripe", guide: "stripe" },
  {
    service: "Google or OpenID Connect sign-in",
    set: "issuer = origins.google or origins.oidc",
    guide: "google-and-openid-connect",
  },
  { service: "GitHub", set: "OAuth and API base URL = origins.github", guide: "github" },
  {
    service: "TMDB and YouTube",
    set: "base URL = urls.tmdb or urls.youtube",
    guide: "tmdb-and-youtube",
  },
  {
    service: "Slack, Airtable, Expo Push, Turnstile",
    set: "base URL = urls.<service>",
    guide: "slack-airtable-expo-push-and-turnstile",
  },
] as const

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
