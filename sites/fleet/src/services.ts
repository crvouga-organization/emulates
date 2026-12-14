// Based on `mockingbird-fleet catalog`. Review each addition for egress, timers and
// bounded resource use before enabling it on the anonymous host.
import { httpEmulator } from "@crvouga/mockingbird-fleet/in-process"

/** Every emulator, its code loaded on first use. */
export const services = {
  airtable: httpEmulator({
    version: "0.0.0-development",
    load: () => import("@crvouga/mockingbird-service-airtable"),
  }),
  "expo-push": httpEmulator({
    version: "0.0.0-development",
    load: () => import("@crvouga/mockingbird-service-expo-push"),
  }),
  resend: httpEmulator({
    version: "0.0.0-development",
    load: () => import("@crvouga/mockingbird-service-resend"),
  }),
  slack: httpEmulator({
    version: "0.0.0-development",
    load: () => import("@crvouga/mockingbird-service-slack"),
  }),
  stripe: httpEmulator({
    options: { requestId: () => `req_${crypto.randomUUID().replaceAll("-", "")}` },
    version: "0.0.0-development",
    load: () => import("@crvouga/mockingbird-service-stripe"),
  }),
  turnstile: httpEmulator({
    version: "0.0.0-development",
    load: () => import("@crvouga/mockingbird-service-turnstile"),
  }),
}

/** What each one is, for a page or an index. */
export const catalog = [
  { name: "airtable", title: "Airtable", category: "productivity" },
  { name: "expo-push", title: "Expo Push", category: "communication" },
  { name: "resend", title: "Resend", category: "communication" },
  { name: "slack", title: "Slack", category: "communication" },
  { name: "stripe", title: "Stripe", category: "payments" },
  { name: "turnstile", title: "Cloudflare Turnstile", category: "identity" },
]
