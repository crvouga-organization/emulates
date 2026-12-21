import { isSignedId } from "./capability.js"

// Sign-in needs what the API host refuses: pages, redirects and cookies. Each fleet's
// browser-facing emulators therefore get origins of their own, one per provider:
//
//   https://<provider>-<s|u><base32 sha256(fleet id)>.emulates.dev
//
// The label names the fleet's object without being the fleet's key: the hash routes, but it
// cannot reach the fleet's other emulators, its controls or its database. Anyone who sees a
// sign-in page sees the label, so it confers exactly what the page offers.

/** The provider in a browser origin, and the emulator that answers there. */
export const browserServices = {
  google: "oauth-google",
  oidc: "oauth-oidc",
  github: "github",
} as const
export type BrowserAlias = keyof typeof browserServices
export const browserOnly: ReadonlySet<string> = new Set(Object.values(browserServices))

const zone = "emulates.dev"
const alphabet = "abcdefghijklmnopqrstuvwxyz234567"
const host = /^(google|oidc|github)-([su])([a-z2-7]{52})\.emulates\.dev$/

function base32(bytes: Uint8Array) {
  let out = ""
  let bits = 0
  let value = 0
  for (const byte of bytes) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += alphabet[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += alphabet[(value << (5 - bits)) & 31]
  return out
}

/** Decodes only the one canonical spelling of 32 bytes, so a fleet has a single origin. */
function unbase32(text: string) {
  const bytes = new Uint8Array(32)
  let bits = 0
  let value = 0
  let at = 0
  for (const char of text) {
    value = ((value << 5) | alphabet.indexOf(char)) & 0xfff
    bits += 5
    if (bits >= 8) {
      if (at === 32) return
      bytes[at++] = (value >>> (bits - 8)) & 255
      bits -= 8
    }
  }
  // 52 characters carry 260 bits: the last 4 must be zero.
  if (at !== 32 || (value & ((1 << bits) - 1)) !== 0) return
  return bytes
}

const hex = (bytes: Uint8Array) =>
  Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")

/** Every browser origin of a fleet, keyed by provider. */
export async function browserOrigins(id: string) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id)))
  const label = (isSignedId(id) ? "s" : "u") + base32(digest)
  return Object.fromEntries(
    Object.keys(browserServices).map((alias) => [alias, `https://${alias}-${label}.${zone}`]),
  ) as Record<BrowserAlias, string>
}

/** Which fleet object and emulator a browser origin names, or nothing for any other host. */
export function browserTarget(hostname: string) {
  const match = host.exec(hostname)
  if (!match) return
  const digest = unbase32(match[3] as string)
  if (!digest) return
  const hash = hex(digest)
  const alias = match[1] as BrowserAlias
  return {
    alias,
    service: browserServices[alias],
    hash,
    object: match[2] === "s" ? `signed-${hash}` : hash,
  }
}

/**
 * The emulator administration the fleet's admin token may reach from the API host:
 * `/v1/fleets/<id>/admin/<provider>/<operation>`. Everything else under `/__admin` stays private.
 */
const idSeg = "[A-Za-z0-9_-]{1,128}"
type AdminRouteSpec = {
  pattern: RegExp
  internalPattern: RegExp
  methods: string[]
  rewrite: (match: RegExpExecArray) => string
}
const adminRoutes: Record<string, AdminRouteSpec[]> = {
  resend: [
    {
      pattern: /^outbox$/,
      internalPattern: /^\/__admin\/outbox$/,
      methods: ["GET"],
      rewrite: () => "/__admin/outbox",
    },
  ],
  twilio: [
    {
      pattern: /^outbox$/,
      internalPattern: /^\/__admin\/outbox$/,
      methods: ["GET"],
      rewrite: () => "/__admin/outbox",
    },
  ],
  slack: [
    {
      pattern: /^outbox$/,
      internalPattern: /^\/__admin\/outbox$/,
      methods: ["GET"],
      rewrite: () => "/__admin/outbox",
    },
  ],
  turnstile: [
    {
      pattern: /^issue$/,
      internalPattern: /^\/__admin\/issue$/,
      methods: ["POST"],
      rewrite: () => "/__admin/issue",
    },
    {
      pattern: /^attempts$/,
      internalPattern: /^\/__admin\/attempts$/,
      methods: ["GET"],
      rewrite: () => "/__admin/attempts",
    },
  ],
  stripe: [
    {
      pattern: new RegExp(`^checkout/sessions/(${idSeg})/complete$`),
      internalPattern: new RegExp(`^/__admin/checkout/sessions/${idSeg}/complete$`),
      methods: ["POST"],
      rewrite: (match) => `/__admin/checkout/sessions/${match[1]}/complete`,
    },
    {
      pattern: new RegExp(`^checkout/sessions/(${idSeg})/expire$`),
      internalPattern: new RegExp(`^/__admin/checkout/sessions/${idSeg}/expire$`),
      methods: ["POST"],
      rewrite: (match) => `/__admin/checkout/sessions/${match[1]}/expire`,
    },
  ],
  "oauth-google": [
    {
      pattern: /^clients$/,
      internalPattern: /^\/__admin\/clients$/,
      methods: ["GET", "POST"],
      rewrite: () => "/__admin/clients",
    },
    {
      pattern: /^accounts$/,
      internalPattern: /^\/__admin\/accounts$/,
      methods: ["GET", "POST"],
      rewrite: () => "/__admin/accounts",
    },
  ],
  "oauth-oidc": [
    {
      pattern: /^clients$/,
      internalPattern: /^\/__admin\/clients$/,
      methods: ["GET", "POST"],
      rewrite: () => "/__admin/clients",
    },
    {
      pattern: /^accounts$/,
      internalPattern: /^\/__admin\/accounts$/,
      methods: ["GET", "POST"],
      rewrite: () => "/__admin/accounts",
    },
  ],
  github: [
    {
      pattern: /^repositories$/,
      internalPattern: /^\/__admin\/github\/repositories$/,
      methods: ["POST"],
      rewrite: () => "/__admin/github/repositories",
    },
    {
      pattern: /^scenarios$/,
      internalPattern: /^\/__admin\/github\/scenarios$/,
      methods: ["POST"],
      rewrite: () => "/__admin/github/scenarios",
    },
    {
      pattern: /^refs\/move$/,
      internalPattern: /^\/__admin\/github\/refs\/move$/,
      methods: ["POST"],
      rewrite: () => "/__admin/github/refs/move",
    },
  ],
}

/** The admin path a `/v1/fleets/<id>/admin/<name>/<operation>` call reaches, if any. */
export function adminRoute(name: string, operation: string) {
  const service = (browserServices as Record<string, string>)[name] ?? name
  const routes = adminRoutes[service]
  if (!routes) return
  for (const route of routes) {
    const match = route.pattern.exec(operation)
    if (match) return { service, methods: route.methods, path: route.rewrite(match) }
  }
  return
}

/** Whether a request inside the fleet is one of the admin calls above. */
export function isAdminCall(service: string, method: string, path: string) {
  return (adminRoutes[service] ?? []).some(
    (route) => route.internalPattern.test(path) && route.methods.includes(method),
  )
}

const passHeaders =
  /^(?:location|www-authenticate|link|etag|last-modified|retry-after|content-length|content-disposition|vary|x-oauth-scopes|x-accepted-oauth-scopes|x-github-[a-z-]+|x-ratelimit-[a-z-]+|access-control-[a-z-]+)$/
const pageTypes =
  /^(?:text\/html|application\/json|text\/plain|application\/x-www-form-urlencoded|text\/javascript|application\/javascript|application\/vnd\.github(?:\.[a-z0-9.+-]+)?(?:\+json)?|application\/octet-stream|application\/octocat-stream)\b/i

/**
 * The headers a browser origin answers with. Pages keep their own policy, never frameable;
 * cookies stay on this one host; nothing is indexed or cached.
 */
export function browserHeaders(response: Response) {
  const headers = new Headers({
    "cache-control": "no-store",
    "referrer-policy": "no-referrer",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    "x-robots-tag": "noindex, nofollow",
  })
  for (const [key, value] of response.headers) if (passHeaders.test(key)) headers.set(key, value)
  const type = response.headers.get("content-type") ?? ""
  headers.set("content-type", pageTypes.test(type) ? type : "text/plain")
  const policy = response.headers.get("content-security-policy")
  headers.set(
    "content-security-policy",
    policy
      ? /frame-ancestors/.test(policy)
        ? policy
        : `${policy}; frame-ancestors 'none'`
      : "default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action *; base-uri 'none'; frame-ancestors 'none'",
  )
  for (const cookie of response.headers.getSetCookie()) {
    const kept = cookie
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part && !/^(?:domain|secure|samesite)\s*(?:=|$)/i.test(part))
    // Host-only, Secure, and Lax: a sign-in cookie must not ride a cross-site form post.
    headers.append("set-cookie", [...kept, "Secure", "SameSite=Lax"].join("; "))
  }
  return headers
}

/** Says plainly, on every page, that this is a test sign-in and never a real provider. */
export function labelPage(response: Response) {
  if (!/^text\/html\b/i.test(response.headers.get("content-type") ?? "")) return response
  return new HTMLRewriter()
    .on("body", {
      element(body) {
        body.prepend(
          '<p role="note" data-testid="emulates-hosted-note">Test sign-in on emulates.dev. This is not Google or GitHub, and it never asks for a password.</p>',
          { html: true },
        )
      },
    })
    .transform(response)
}
