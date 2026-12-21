// Based on `emulates-fleet catalog`. Review each addition for egress, timers and
// bounded resource use before enabling it on the anonymous host.
import { httpEmulator } from "@crvouga/emulates-fleet/in-process"

/** Who the sign-in chooser offers before the owner adds anyone. Synthetic, never real people. */
const testAccounts = [
  { id: "test-user", email: "test.user@example.test", name: "Test User" },
  { id: "second-user", email: "second.user@example.test", name: "Second User" },
]

/** Every emulator, its code loaded on first use. */
export const services = {
  airtable: httpEmulator({
    version: "0.0.0-development",
    load: () => import("@crvouga/emulates-service-airtable"),
  }),
  "expo-push": httpEmulator({
    version: "0.0.0-development",
    load: () => import("@crvouga/emulates-service-expo-push"),
  }),
  // GitHub's REST API and its OAuth app sign-in, served on the fleet's GitHub origin so the
  // authorize page, its cookie and the redirect back work. Webhook deliveries are recorded and
  // readable through the API, never sent: the public host has no egress.
  github: httpEmulator({
    options: { trackQuota: false },
    version: "0.0.0-development",
    load: () => import("@crvouga/emulates-service-github"),
  }),
  // Sign in with Google and generic OpenID Connect, each on its own origin per fleet.
  // RS256 signing keys persist in the fleet snapshot so issued ID tokens survive idle sleep.
  "oauth-google": httpEmulator({
    options: { provider: "google", accounts: testAccounts },
    version: "0.0.0-development",
    load: () => import("@crvouga/emulates-service-oauth"),
  }),
  "oauth-oidc": httpEmulator({
    options: { provider: "oidc", accounts: testAccounts },
    version: "0.0.0-development",
    load: () => import("@crvouga/emulates-service-oauth"),
  }),
  resend: httpEmulator({
    version: "0.0.0-development",
    load: () => import("@crvouga/emulates-service-resend"),
  }),
  s3: httpEmulator({
    options: { minPartSize: 1 },
    version: "0.0.0-development",
    load: () => import("@crvouga/emulates-service-s3"),
  }),
  slack: httpEmulator({
    version: "0.0.0-development",
    load: () => import("@crvouga/emulates-service-slack"),
  }),
  stripe: httpEmulator({
    options: { requestId: () => `req_${crypto.randomUUID().replaceAll("-", "")}` },
    version: "0.0.0-development",
    load: () => import("@crvouga/emulates-service-stripe"),
  }),
  // A synthetic movie catalog, built from a seeded vocabulary: the same films on every boot.
  tmdb: httpEmulator({
    version: "0.0.0-development",
    load: () => import("@crvouga/emulates-service-tmdb"),
  }),
  // Trailers and channels that agree with TMDB's YouTube keys, from the same seed.
  youtube: httpEmulator({
    options: { trackQuota: false },
    version: "0.0.0-development",
    load: () => import("@crvouga/emulates-service-youtube"),
  }),
  turnstile: httpEmulator({
    version: "0.0.0-development",
    load: () => import("@crvouga/emulates-service-turnstile"),
  }),
  // Messages, Verify and Lookup. Status callbacks and inbound webhooks need egress, which the
  // public host never has: a sent message is captured in the fleet's outbox instead.
  twilio: httpEmulator({
    version: "0.0.0-development",
    load: () => import("@crvouga/emulates-service-twilio"),
  }),
}

/** What each one is, for a page or an index. */
export const catalog = [
  { name: "airtable", title: "Airtable", category: "productivity" },
  { name: "expo-push", title: "Expo Push", category: "communication" },
  { name: "github", title: "GitHub", category: "developer" },
  { name: "oauth-google", title: "Sign in with Google", category: "identity" },
  { name: "oauth-oidc", title: "OpenID Connect sign-in", category: "identity" },
  { name: "resend", title: "Resend", category: "communication" },
  { name: "s3", title: "Amazon S3", category: "storage" },
  { name: "slack", title: "Slack", category: "communication" },
  { name: "stripe", title: "Stripe", category: "payments" },
  { name: "tmdb", title: "TMDB", category: "media" },
  { name: "turnstile", title: "Cloudflare Turnstile", category: "identity" },
  { name: "twilio", title: "Twilio", category: "communication" },
  { name: "youtube", title: "YouTube Data API", category: "media" },
]
