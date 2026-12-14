import type { Objects } from "./tcp-budget.js"

const origin = "https://fleet.mockingbird.codes"
const DAY = 86_400_000
// SQLite metadata, the fleet row and the chunk index cost bytes beyond the documents,
// so even an empty fleet holds a lease.
export const LEASE_BASE = 16 * 1024
// Leases round up to an eighth of their size, at least this, so a growing fleet asks
// the shard a logarithmic number of times and an empty one holds 16 KiB.
export const LEASE_STEP = 16 * 1024
export type Lease = { bytes: number; until: number }
export type Outcome = "ok" | "limit" | "unavailable"

// A changed document rewrites at most every 128 KiB chunk, plus its index and the
// fleet row. Deleting a row later is billed as a write too, so pay for it now.
// Conservative: unchanged chunks are not actually written.
export const rowsFor = (bytes: number) => 2 * Math.ceil(bytes / 131_072) + 2
// One journal frame: its row now and on deletion, the fleet row and the index.
export const JOURNAL_ROWS = 4
// A new fleet: its table, its row, its alarm, and their deletion at expiry.
export const ALLOCATION_ROWS = 6
// The smallest block a Fleet asks for. It bounds meter calls to the shard at
// ROWS / METER_BLOCK a day, whatever the size of each write.
export const METER_BLOCK = 32
// A refused lease is not asked again for this long by the same Fleet.
export const LEASE_RETRY = 60_000

async function ask(budget: Objects, shard: string, path: string, source?: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      budget
        .getByName(shard)
        .fetch(new Request(origin + path, { headers: source ? { share: source } : {} })),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), 2000)
      }),
    ])
  } catch {
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

// Daily row credits for one Fleet. Blocks start at METER_BLOCK and double, so an
// evicted Fleet can waste at most as many credits as it has already used. A refusal
// holds for the rest of the UTC day, for the spent source or, once the shard's pool
// is spent, for everyone, so a denied writer is not asked about again per write.
export class Writes {
  private day = -1
  private credits = 0
  private block = 0
  private readonly refused = new Set<string>()
  constructor(private readonly budget: Objects) {}

  async take(rows: number, shard: string, source?: string): Promise<Outcome> {
    const day = Math.floor(Date.now() / DAY)
    if (day !== this.day) {
      this.day = day
      this.credits = 0
      this.block = 0
      this.refused.clear()
    }
    if (this.credits >= rows) {
      this.credits -= rows
      return "ok"
    }
    if (this.refused.has("*") || (source && this.refused.has(source))) return "limit"
    const want = Math.min(4096, Math.max(rows - this.credits, this.block * 2, METER_BLOCK))
    const response = await ask(this.budget, shard, `/rows/${want}`, source)
    if (!response) return "unavailable"
    if (response.status === 429 && day === this.day && this.refused.size < 256)
      this.refused.add(source && response.headers.has("share-until") ? source : "*")
    if (!response.ok) return response.status === 429 ? "limit" : "unavailable"
    if (day !== this.day) return "ok"
    this.block = want
    this.credits += want - rows
    return "ok"
  }
}

// Lease what a fleet stores until a few days past its expiry. Renew only when the lease
// would end within a day of expiry, grow in steps and give bytes back on large shrinks.
export async function lease(
  budget: Objects,
  shard: string,
  source: string | undefined,
  held: Lease | undefined,
  bytes: number | "release",
  expires: number,
  refuseGrowth = false,
): Promise<Lease | "limit" | "unavailable" | undefined> {
  const end = Math.floor(expires / DAY)
  const need = bytes === "release" ? 0 : bytes + LEASE_BASE
  const step = Math.max(LEASE_STEP, 2 ** Math.floor(Math.log2(Math.max(1, need))) / 8)
  const want: Lease = { bytes: Math.ceil(need / step) * step, until: end + 3 }
  const now = Math.floor(Date.now() / DAY)
  const current = held && held.until >= now ? held : undefined
  if (!current && !want.bytes) return undefined
  if (
    current &&
    current.until > end &&
    current.bytes >= want.bytes &&
    current.bytes - want.bytes < Math.max(4 * LEASE_STEP, want.bytes)
  )
    return undefined
  if (refuseGrowth && want.bytes > (current?.bytes ?? 0)) return "limit"
  const path = `/lease/${want.bytes}/${want.until}/${current?.bytes ?? 0}/${current?.until ?? 0}`
  const response = await ask(budget, shard, path, source)
  if (!response) return "unavailable"
  if (!response.ok) return response.status === 429 ? "limit" : "unavailable"
  return want
}
