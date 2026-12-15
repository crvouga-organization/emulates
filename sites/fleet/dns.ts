// Keeps the proxied wildcard record that brings per-fleet browser origins
// (<provider>-<label>.emulates.dev) to the Worker's `*.emulates.dev/*` route. Explicit records
// (the apex, www, fleet, db) still win over the wildcard. Idempotent; never edits other records.
const token = process.env.CLOUDFLARE_API_TOKEN
const zoneName = "emulates.dev"
const api = "https://api.cloudflare.com/client/v4"

type Envelope<T> = { success: boolean; result: T; errors?: { code: number; message: string }[] }

async function call<T>(path: string, init?: RequestInit) {
  const response = await fetch(api + path, {
    ...init,
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
  })
  const body = (await response.json()) as Envelope<T>
  if (!response.ok || !body.success)
    throw Error(`${response.status} ${(body.errors ?? []).map((e) => e.message).join("; ")}`)
  return body.result
}

if (!token) throw Error("CLOUDFLARE_API_TOKEN is required")
try {
  const [zone] = await call<{ id: string }[]>(`/zones?name=${zoneName}`)
  if (!zone) throw Error(`No zone named ${zoneName}`)
  const existing = await call<{ id: string; proxied: boolean }[]>(
    `/zones/${zone.id}/dns_records?name=${encodeURIComponent(`*.${zoneName}`)}`,
  )
  if (existing.some((record) => record.proxied)) console.log(`*.${zoneName} is in place`)
  else if (existing.length)
    console.log(`::warning::*.${zoneName} exists but is not proxied: browser origins stay offline`)
  else {
    await call(`/zones/${zone.id}/dns_records`, {
      method: "POST",
      body: JSON.stringify({
        type: "AAAA",
        name: "*",
        content: "100::",
        proxied: true,
        comment: "emulates per-fleet browser origins (Worker route *.emulates.dev/*)",
      }),
    })
    console.log(`Created the proxied *.${zoneName} record`)
  }
} catch (error) {
  // The API host keeps working without it; only sign-in and GitHub origins are missing.
  console.log(
    `::warning::Could not ensure *.${zoneName} (${error instanceof Error ? error.message : error}). The deploy token needs Zone DNS Edit on ${zoneName} for per-fleet browser origins.`,
  )
}
