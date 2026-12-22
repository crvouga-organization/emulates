/**
 * HMAC and encoding primitives for vendor webhook signatures, over WebCrypto so they run
 * wherever the mocks do (Node, Bun, workers).
 */

export type HmacAlgorithm = "SHA-1" | "SHA-256" | "SHA-512"
export type ByteEncoding = "hex" | "base64"

const encoder = new TextEncoder()
const decoder = new TextDecoder()

const asBytes = (bytes: ArrayBuffer | Uint8Array): Uint8Array =>
  bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)

const BASE64 = encoder.encode("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/")
const PADDING = 61

export const toBase64 = (value: ArrayBuffer | Uint8Array): string => {
  const bytes = asBytes(value)
  // Newer engines have an encoder of their own. Object bytes pass through here, so it matters.
  const { toBase64: own } = bytes as { toBase64?(): string }
  if (own) return own.call(bytes)
  const out = new Uint8Array(Math.ceil(bytes.length / 3) * 4)
  let to = 0
  for (let at = 0; at < bytes.length; at += 3) {
    const second = bytes[at + 1]
    const third = bytes[at + 2]
    const bits = ((bytes[at] as number) << 16) | ((second ?? 0) << 8) | (third ?? 0)
    out[to++] = BASE64[bits >> 18] as number
    out[to++] = BASE64[(bits >> 12) & 63] as number
    out[to++] = second === undefined ? PADDING : (BASE64[(bits >> 6) & 63] as number)
    out[to++] = third === undefined ? PADDING : (BASE64[bits & 63] as number)
  }
  return decoder.decode(out)
}

/** Decodes what `atob` does, and throws where it does. */
export const fromBase64 = (value: string): Uint8Array<ArrayBuffer> => {
  const { fromBase64: own } = Uint8Array as {
    fromBase64?(value: string): Uint8Array<ArrayBuffer>
  }
  if (own) return own.call(Uint8Array, value)
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let at = 0; at < binary.length; at++) bytes[at] = binary.charCodeAt(at)
  return bytes
}

const HEX = Array.from({ length: 256 }, (_, byte) => byte.toString(16).padStart(2, "0"))

export const toHex = (value: ArrayBuffer | Uint8Array): string => {
  let hex = ""
  for (const byte of asBytes(value)) hex += HEX[byte]
  return hex
}

const keyBytes = (key: string | Uint8Array): Uint8Array =>
  typeof key === "string" ? encoder.encode(key) : key

/** HMAC of `message` under `key` (a UTF-8 string or raw bytes), encoded as hex or base64. */
export const hmac = async (
  algorithm: HmacAlgorithm,
  key: string | Uint8Array,
  message: string | Uint8Array,
  encoding: ByteEncoding = "hex",
): Promise<string> => {
  const imported = await crypto.subtle.importKey(
    "raw",
    keyBytes(key) as BufferSource,
    { name: "HMAC", hash: algorithm },
    false,
    ["sign"],
  )
  const signed = await crypto.subtle.sign(
    "HMAC",
    imported,
    (typeof message === "string" ? encoder.encode(message) : message) as BufferSource,
  )
  return encoding === "hex" ? toHex(signed) : toBase64(signed)
}

/** SHA digest of `input`, hex-encoded. */
export const sha = async (
  algorithm: "SHA-1" | "SHA-256" | "SHA-512",
  input: string | Uint8Array,
): Promise<string> =>
  toHex(
    await crypto.subtle.digest(
      algorithm,
      (typeof input === "string" ? encoder.encode(input) : input) as BufferSource,
    ),
  )

/**
 * The raw key of a Svix-style secret: `whsec_<base64>` (Svix, Resend, Junction) or
 * `fwhsec_<base64>` (Flex). A bare base64 secret is accepted too.
 */
export const svixSecretBytes = (secret: string): Uint8Array => {
  const raw = secret.replace(/^f?whsec_/, "")
  try {
    return fromBase64(raw)
  } catch {
    throw new TypeError("webhook secret must be whsec_<base64> (as Svix issues it)")
  }
}

/** `v1,<base64 HMAC-SHA256>` over `"<id>.<timestamp>.<body>"`, as Svix signs. */
export const signSvix = async (
  secret: string,
  messageId: string,
  timestampSeconds: number,
  body: string,
): Promise<string> =>
  `v1,${await hmac("SHA-256", svixSecretBytes(secret), `${messageId}.${timestampSeconds}.${body}`, "base64")}`

/** `t=<unix>,v1=<hex HMAC-SHA256(secret, "<t>.<body>")>`, as Stripe (and Persona) sign. */
export const signTimestamped = async (
  secret: string,
  timestampSeconds: number,
  body: string,
): Promise<string> =>
  `t=${timestampSeconds},v1=${await hmac("SHA-256", secret, `${timestampSeconds}.${body}`, "hex")}`

/**
 * Twilio's `X-Twilio-Signature`: base64 HMAC-SHA1 of the full URL followed by every form
 * parameter as `key + value`, keys sorted. Sign against the public URL the app is
 * configured with, not the address the request is actually posted to.
 */
export const signTwilio = async (
  authToken: string,
  url: string,
  params: Record<string, string>,
): Promise<string> => {
  const payload =
    url +
    Object.keys(params)
      .sort()
      .map((key) => `${key}${params[key]}`)
      .join("")
  return hmac("SHA-1", authToken, payload, "base64")
}

/** Constant-time string comparison, so a verifier in a test double does not leak timing. */
export const timingSafeEqual = (a: string, b: string): boolean => {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}
