const utf8 = new TextEncoder()
const pairs = Array.from({ length: 256 }, (_, x) => x.toString(16).padStart(2, "0"))
const hex = (bytes: Uint8Array) => {
  let out = ""
  for (const byte of bytes) out += pairs[byte]
  return out
}
let cached: { secret: string; key: CryptoKey } | undefined
export const templates = ["empty", "extensions", "notes", "demo"]
const day = 86400000
export type Grant = { id: string; database: string; admin: string; until: number; days: number }

// Non-overlapping PRF outputs for HTTP, TCP and administration. Revealing
// either 128-bit authenticator does not reveal the other or the owner token.
async function sign(secret: string, prefix: string): Promise<Grant> {
  if (secret.length < 32) throw Error("Invalid signing key")
  if (cached?.secret !== secret) {
    const key = await crypto.subtle.importKey(
      "raw",
      utf8.encode(secret),
      { name: "HMAC", hash: "SHA-512" },
      false,
      ["sign"],
    )
    cached = { secret, key }
  }
  const tag = hex(
    new Uint8Array(await crypto.subtle.sign("HMAC", cached.key, utf8.encode(`fleet-v1/${prefix}`))),
  )
  const days = prefix.startsWith("af")
    ? 0
    : prefix.startsWith("ad")
      ? 45
      : prefix.startsWith("a3")
        ? 3
        : 7
  const activationDays = days === 0 ? 7 : days
  return {
    id: prefix + tag.slice(0, 32),
    database: prefix + tag.slice(32, 64),
    admin: tag.slice(64),
    days,
    until: parseInt(prefix.slice(2, 10), 16) * 1000 + activationDays * day,
  }
}
export function issue(
  secret: string,
  short: boolean,
  template = 0,
  extended: boolean | "forever" = false,
) {
  return sign(
    secret,
    (short ? "a3" : extended === "forever" ? "af" : extended ? "ad" : "a7") +
      Math.floor(Date.now() / 1000)
        .toString(16)
        .padStart(8, "0") +
      template.toString(16).padStart(2, "0") +
      hex(crypto.getRandomValues(new Uint8Array(10))),
  )
}
export async function verify(secret: string | undefined, token: string, db = false) {
  if (!secret || !/^a[37df][a-f0-9]{62}$/.test(token)) return
  const grant = await sign(secret, token.slice(0, 32))
  const expected = db ? grant.database : grant.id
  let diff = 0
  for (let i = 32; i < 64; i++) diff |= token.charCodeAt(i) ^ expected.charCodeAt(i)
  return diff ? undefined : grant
}
export function authorize(headers: Headers, grant: Grant) {
  const selected = templates[parseInt(grant.id.slice(10, 12), 16)]
  if (!selected) throw Error("Unknown template")
  headers.set("x-mockingbird-template", selected)
  headers.set("x-mockingbird-activate", String(grant.until))
  headers.set("x-mockingbird-owner", grant.admin)
  headers.set("x-mockingbird-retention", String(grant.days))
}
