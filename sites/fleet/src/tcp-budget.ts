// Each of the 16 shards has a hard, independent share of both daily limits.
// The selector comes from the Worker, never a caller-provided object name.
export const TCP_CALLS = 16_384
export const EXTENDED = { activations: 1560, uploads: 1800, seconds: 5040 } as const
export const TCP_SECONDS = 21_600
export type Objects = { getByName(id: string): { fetch(request: Request): Promise<Response> } }
export const shardFor = (id: string) => `tcp-${id.slice(0, 1)}`
const origin = "https://fleet.mockingbird.codes"

// Use a separate negative cache for each shard. No HTTP lockout on TCP exhaustion.
// A spent per-source share is cached per source, never for the whole shard.
const denied = new Map<string, number>()
const sourceDenied = new Map<string, number>()
const sourced = (share?: string): Record<string, string> => (share ? { share } : {})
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
  const response = await objects
    .getByName(shard)
    .fetch(new Request(`${origin}/tcp`, { headers: sourced(share) }))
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
export async function reserve(
  objects: Objects,
  shard: string,
  seconds: 1 | 5 | 15,
  share?: string,
) {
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
