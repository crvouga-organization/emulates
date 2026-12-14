import routes from "./tcp-routes.json" with { type: "json" }

// Fair-share identity for anonymous traffic. One IPv4 address or one IPv6 /48 is
// one source: free tunnel brokers hand anyone a /48, so a finer prefix would give
// a single actor 65,536 identities. Anything unparseable shares one bucket.
const v4 = /^(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)$/
export function sourceOf(ip: string | null | undefined): string {
  if (!ip || ip.length > 45) return "invalid"
  if (v4.test(ip)) return ip
  const lower = ip.toLowerCase()
  const mapped = /^::ffff:([\d.]+)$/.exec(lower)?.[1]
  if (mapped) return v4.test(mapped) ? mapped : "invalid"
  const halves = lower.split("::")
  if (halves.length > 2) return "invalid"
  const left = halves[0] ? halves[0].split(":") : []
  const right = halves[1] ? halves[1].split(":") : []
  const missing = 8 - left.length - right.length
  if (halves.length === 2 ? missing < 1 : missing !== 0) return "invalid"
  const groups = [...left, ...Array<string>(halves.length === 2 ? missing : 0).fill("0"), ...right]
  if (!groups.every((g) => /^[0-9a-f]{1,4}$/.test(g))) return "invalid"
  return `${groups
    .slice(0, 3)
    .map((g) => g.padStart(4, "0"))
    .join(":")}::/48`
}

const utf8 = new TextEncoder()
let cached: { secret: string; key: CryptoKey } | undefined
// Counters only ever see a keyed, scope- and day-specific digest. Without the
// signing key a plain digest is pseudonymous, not anonymous.
export async function sourceKey(secret: string | undefined, scope: string, source: string) {
  const data = utf8.encode(`source-v1/${scope}/${source}`)
  let bytes: ArrayBuffer
  if (secret) {
    if (cached?.secret !== secret) {
      const key = await crypto.subtle.importKey(
        "raw",
        utf8.encode(secret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
      )
      cached = { secret, key }
    }
    bytes = await crypto.subtle.sign("HMAC", cached.key, data)
  } else bytes = await crypto.subtle.digest("SHA-256", data)
  return Array.from(new Uint8Array(bytes, 0, 8), (b) => b.toString(16).padStart(2, "0")).join("")
}

// The relay's own address is the A record clients dial (no reserved IP, no IPv6).
// Only a connection from that address may name the client it relays for.
// Resolution failures keep the last answer, so a DNS outage cannot revoke the relay.
let relays: { until: number; addresses: Set<string> } | undefined
let pending: Promise<Set<string>> | undefined
export async function relayAddresses(
  configured: string | undefined,
  fetcher: typeof fetch = fetch,
): Promise<Set<string>> {
  if (configured !== undefined) return new Set(configured.split(",").filter(Boolean))
  const now = Date.now()
  if (relays && now < relays.until) return relays.addresses
  pending ??= (async () => {
    try {
      const response = await fetcher(
        `https://cloudflare-dns.com/dns-query?name=${routes.host}&type=A`,
        { headers: { accept: "application/dns-json" }, signal: AbortSignal.timeout(2000) },
      )
      if (!response.ok) throw Error("Resolver unavailable")
      const { Answer } = (await response.json()) as { Answer?: { type: number; data: string }[] }
      const addresses = new Set(
        (Answer ?? []).filter((a) => a.type === 1 && v4.test(a.data)).map((a) => a.data),
      )
      if (!addresses.size) throw Error("No relay address")
      relays = { until: Date.now() + 60_000, addresses }
    } catch {
      relays = { until: Date.now() + 10_000, addresses: relays?.addresses ?? new Set() }
    }
    return relays.addresses
  })().finally(() => {
    pending = undefined
  })
  return pending
}
