// Each of the 16 shards has a hard, independent share of every daily limit.
// The selector comes from the Worker, never a caller-provided object name.
// The pools are sized so that every pool spent in full, every day, by an attacker
// still fits the Workers Paid inclusions. test/ceiling.test.ts holds that proof.
export const TCP_CALLS = 2_048
// Active Fleet seconds, 13.3 fleet-hours a day across shards.
export const TCP_SECONDS = 3_000
// Extended retention trades fleet seconds for R2 archiving, restores and cooling alarms.
export const EXTENDED = { activations: 600, uploads: 700, seconds: 2_400 } as const
// Metered SQLite rows written by HTTP mutations, PostgreSQL commits and lease growth,
// each charged again for its eventual deletion.
export const ROWS = 50_000
// Leased stored bytes. 16 shards hold at most 3.6 GB, below the 5 GB inclusion.
export const STORAGE = 225_000_000
// Leased R2 archive bytes per shard. 16 shards hold at most 9.0 GB, inside R2's 10 GB free tier.
export const ARCHIVE_STORAGE = 562_500_000
// Reserve top 15% of each shard for existing fleets to re-freeze and grow (7.65 GB soft cap).
export const ARCHIVE_SOFT_RESERVE = Math.floor(ARCHIVE_STORAGE * 0.85)
// Net R2 archive growth per shard per UTC day (128 MB/day across 16 shards).
export const ARCHIVE_DAILY_GROWTH = 8_000_000
// Every TCP message may burn the Worker's limits.cpu_ms of CPU, which the frozen
// Workers clock never shows. Charge each one that much active time.
export const MESSAGE_CPU_MS = 100
export type Objects = { getByName(id: string): { fetch(request: Request): Promise<Response> } }
export const shardFor = (id: string) => `tcp-${id.slice(0, 1)}`
const origin = "https://fleet.emulates.dev"

// Use a separate negative cache for each shard. No HTTP lockout on TCP exhaustion.
// A spent per-source share is cached per source, never for the whole shard.
const denied = new Map<string, number>()
const sourceDenied = new Map<string, number>()
const sourced = (share?: string): Record<string, string> => (share ? { share } : {})
/** Drop cached refusals after the allowance changes, so a recovery takes effect at once. */
export function forgetTcpDenials() {
  denied.clear()
  sourceDenied.clear()
}
export async function admitTcp(objects: Objects, shard: string, share?: string) {
  const now = Date.now()
  const until = Math.max(
    denied.get(shard) ?? 0,
    share ? (sourceDenied.get(`${shard}/${share}`) ?? 0) : 0,
  )
  if (now < until)
    return new Response(null, {
      status: 429,
      headers: { "retry-after": String(Math.ceil((until - now) / 1000)) },
    })
  const response = await objects.getByName(shard).fetch(
    new Request(`${origin}/tcp`, {
      headers: { ...sourced(share), "x-include-second": "1" },
    }),
  )
  if (response.status === 429) {
    const closed = Number(response.headers.get("closed-until"))
    if (closed) denied.set(shard, closed)
    const spent = Number(response.headers.get("share-until"))
    if (spent && share) {
      if (sourceDenied.size >= 4096) sourceDenied.clear()
      sourceDenied.set(`${shard}/${share}`, spent)
    }
  }
  return response
}

// One reservation covers all concurrent services/sockets on this Fleet DO.
// Abandoned slices expire without refund. Fail closed on quota or RPC failure.
export async function reserve(objects: Objects, shard: string, seconds: 5 | 15, share?: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const response = await Promise.race([
      objects
        .getByName(shard)
        .fetch(new Request(`${origin}/seconds/${seconds}`, { headers: sourced(share) })),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 2000)
      }),
    ])
    if (response?.ok) return Date.now() + seconds * 1000
  } catch {
    /* unavailable */
  } finally {
    clearTimeout(timer)
  }
  return 0
}
