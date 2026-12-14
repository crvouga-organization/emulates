import { createPublicKey, publicEncrypt } from "node:crypto"
import type { Limits } from "./limits.js"

// Only the non-authenticating identifier, dashboard label and limits go to the wizard.
// Do not put these account details in plaintext in public Actions logs.
export async function sealedIdentity(
  token: string,
  account: string,
  publicKey: string,
  request = fetch,
  limits?: Limits,
) {
  if (!/^[a-f0-9]{32}$/.test(account)) return
  const key = createPublicKey({
    key: Buffer.from(publicKey, "base64"),
    format: "der",
    type: "spki",
  })
  if (key.asymmetricKeyType !== "rsa" || key.asymmetricKeyDetails?.modulusLength !== 3072) return
  async function get(path: string) {
    const response = await request(`https://api.cloudflare.com/client/v4/${path}`, {
      headers: { authorization: `Bearer ${token}` },
      redirect: "error",
      signal: AbortSignal.timeout(8000),
    })
    if (!response.ok) return
    const data = (await response.json()) as {
      success: boolean
      result?: { id: string; name?: string; status?: string }
    }
    return data.success ? data.result : undefined
  }
  for (const scope of ["user", "account"]) {
    const base = scope === "user" ? "user/tokens" : `accounts/${account}/tokens`
    const verified = await get(`${base}/verify`)
    if (verified?.status !== "active" || !/^[a-f0-9]{32}$/.test(verified.id)) continue
    const id = verified.id
    const details = await get(`${base}/${id}`).catch(() => undefined)
    const label = details?.id === id ? details.name : undefined
    const name =
      typeof label === "string" &&
      !label.includes(token) &&
      Buffer.byteLength(JSON.stringify(label)) <= 140
        ? label
        : undefined
    return publicEncrypt(
      { key, oaepHash: "sha256" },
      Buffer.from(JSON.stringify({ scope, id, name, limits })),
    ).toString("base64")
  }
  return undefined
}
