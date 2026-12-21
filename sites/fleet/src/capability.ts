const utf8 = new TextEncoder()
const pairs = Array.from({ length: 256 }, (_, x) => x.toString(16).padStart(2, "0"))
const hex = (bytes: Uint8Array) => {
  let out = ""
  for (const byte of bytes) out += pairs[byte]
  return out
}
const cachedKeys = new Map<string, CryptoKey>()
const MAX_CACHED_KEYS = 64
// Append-only decode registry: indices are encoded directly inside issued signed tokens.
export const templates = ["empty", "extensions", "notes", "demo"]
// Templates allowed on POST /v1/fleets?template=. Keep separate so old indices stay readable.
export const issuableTemplates: readonly string[] = templates
const day = 86400000
export type Grant = { id: string; database: string; admin: string; until: number; days: number }

export const isSignedId = (id: string) => /^a[37df][a-f0-9]{62}$/.test(id)
export const isUnsignedId = (id: string) => /^[0-9a-f]{32}$/.test(id)
export const isFleetId = (id: string) => isSignedId(id) || isUnsignedId(id)

export function signingKeys(primary?: string, previous?: string): string[] {
  const keys: string[] = []
  if (primary && primary.length >= 32) keys.push(primary)
  if (previous) {
    for (const part of previous.split(",")) {
      const trimmed = part.trim()
      if (trimmed.length >= 32 && !keys.includes(trimmed)) keys.push(trimmed)
    }
  }
  return keys
}

// Non-overlapping PRF outputs for HTTP, TCP and administration. Revealing
// either 128-bit authenticator does not reveal the other or the owner token.
async function sign(secret: string, prefix: string): Promise<Grant> {
  if (secret.length < 32) throw Error("Invalid signing key")
  let key = cachedKeys.get(secret)
  if (!key) {
    key = await crypto.subtle.importKey(
      "raw",
      utf8.encode(secret),
      { name: "HMAC", hash: "SHA-512" },
      false,
      ["sign"],
    )
    if (cachedKeys.size >= MAX_CACHED_KEYS) {
      const oldest = cachedKeys.keys().next().value
      if (oldest !== undefined) cachedKeys.delete(oldest)
    }
    cachedKeys.set(secret, key)
  }
  const tag = hex(
    new Uint8Array(await crypto.subtle.sign("HMAC", key, utf8.encode(`fleet-v1/${prefix}`))),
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
  if (
    templates.length > 256 ||
    !Number.isSafeInteger(template) ||
    template < 0 ||
    template >= templates.length
  )
    throw Error("Invalid template index")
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
export async function verify(
  secretOrKeys: string | readonly string[] | undefined,
  token: string,
  db = false,
) {
  const keys =
    typeof secretOrKeys === "string" ? [secretOrKeys] : secretOrKeys ? [...secretOrKeys] : []
  if (!keys.length || !isSignedId(token)) return
  const prefix = token.slice(0, 32)
  for (const secret of keys) {
    if (!secret || secret.length < 32) continue
    const grant = await sign(secret, prefix)
    const expected = db ? grant.database : grant.id
    let diff = 0
    for (let i = 32; i < 64; i++) diff |= token.charCodeAt(i) ^ expected.charCodeAt(i)
    if (diff === 0) return grant
  }
  return undefined
}
export function authorize(headers: Headers, grant: Grant) {
  const index = parseInt(grant.id.slice(10, 12), 16)
  // On rollback past a newer template index, let non-Postgres services keep answering;
  // Postgres rejects unknown template names only if opening an empty database.
  const selected = templates[index] ?? `unknown:${index}`
  headers.set("x-emulates-template", selected)
  headers.set("x-emulates-activate", String(grant.until))
  headers.set("x-emulates-owner", grant.admin)
  headers.set("x-emulates-retention", String(grant.days))
}
