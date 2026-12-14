import { readBounded } from "./body.js"

const utf8 = new TextEncoder()
let cached: { secret: string; key: CryptoKey } | undefined

// Deliveries only invalidate the current estimate. Never apply event deltas.
// A duplicate or late delivery can at most request another reconciliation.
export async function authentic(request: Request, login: string, secret: string) {
  const mac = request.headers.get("x-hub-signature-256")?.match(/^sha256=([0-9a-f]{64})$/)?.[1]
  if (
    !request.body ||
    !mac ||
    request.headers.get("x-github-event") !== "sponsorship" ||
    request.headers.has("content-encoding")
  )
    return false
  const body = await readBounded(request.body, 65536, 3000)
  if (typeof body === "string") return false
  if (cached?.secret !== secret) {
    const key = await crypto.subtle.importKey(
      "raw",
      utf8.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    )
    cached = { secret, key }
  }
  const signature = Uint8Array.from(mac.match(/../g) ?? [], (x) => parseInt(x, 16))
  if (!(await crypto.subtle.verify("HMAC", cached.key, signature, await body.arrayBuffer())))
    return false
  try {
    const data = JSON.parse(await body.text())
    return (
      data.sponsorship.sponsorable.login.toLowerCase() === login.toLowerCase() &&
      [
        "created",
        "edited",
        "tier_changed",
        "pending_tier_change",
        "pending_cancellation",
        "cancelled",
      ].includes(data.action)
    )
  } catch {
    return false
  }
}
