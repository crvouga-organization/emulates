import { CHUNK_BYTES } from "./state.js"
import type { Objects } from "./tcp-budget.js"

const origin = "https://fleet.emulates.dev"
const DAY = 86_400_000
// SQLite metadata, the fleet row and the chunk index cost bytes beyond the documents,
// so even an empty fleet holds a lease.
export const LEASE_BASE = 16 * 1024
// Leases round up to an eighth of their size, at least this, so a growing fleet asks
// the shard a logarithmic number of times and an empty one holds 32 KiB.
export const LEASE_STEP = 32 * 1024
// Leases extend past fleet expiry by this many days so a lost release expires naturally.
export const LEASE_SLACK_DAYS = 14
export type Lease = { bytes: number; until: number }
export type Outcome = "ok" | "limit" | "unavailable"
export type ChargeReason = "activate" | "storage" | "r2-storage" | "rows" | "unavailable"
export type ChargeResult =
  | { ok: true; lease?: Lease }
  | { ok: false; reason: ChargeReason; retryAfter?: number; shareLimited?: boolean }

// A changed document rewrites at most every 128 KiB chunk, plus its index and the
// fleet row. Deleting a row later is billed as a write too, so pay for it now.
// Conservative: unchanged chunks are not actually written.
export const rowsFor = (bytes: number) => 2 * Math.ceil(bytes / CHUNK_BYTES) + 2
// One journal frame: its row now and on deletion, the fleet row and the index.
export const JOURNAL_ROWS = 4
// A new fleet: its table, its row, its alarm, and their deletion at expiry.
export const ALLOCATION_ROWS = 6
// The smallest block a Fleet asks for. It bounds meter calls to the shard at
// ROWS / METER_BLOCK a day, whatever the size of each write.
export const METER_BLOCK = 128
// A refused lease is not asked again for this long by the same Fleet.
export const LEASE_RETRY = 60_000

async function ask(budget: Objects, shard: string, path: string, source?: string, body?: string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      budget.getByName(shard).fetch(
        new Request(origin + path, {
          method: body === undefined ? "GET" : "POST",
          headers: {
            ...(source ? { share: source } : {}),
            ...(body === undefined ? {} : { "content-type": "application/json" }),
          },
          ...(body === undefined ? {} : { body }),
        }),
      ),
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

  prepare(rows: number, source?: string) {
    const day = Math.floor(Date.now() / DAY)
    if (day !== this.day) {
      this.day = day
      this.credits = 0
      this.block = 0
      this.refused.clear()
    }
    if (this.credits >= rows) return { status: "ok" as const, day }
    if (this.refused.has("*") || (source && this.refused.has(source)))
      return { status: "limit" as const }
    const want = Math.min(4096, Math.max(rows - this.credits, this.block * 2, METER_BLOCK))
    return { status: "need" as const, want, day }
  }

  consume(rows: number, dayAtStart?: number) {
    if (dayAtStart !== undefined && dayAtStart !== this.day) return
    this.credits = Math.max(0, this.credits - rows)
  }

  credit(want: number, rows: number, dayAtStart: number) {
    if (dayAtStart !== this.day) return
    this.block = want
    this.credits += want - rows
  }

  refuse(source: string | undefined, shareLimited: boolean, dayAtStart: number) {
    if (dayAtStart === this.day && this.refused.size < 256)
      this.refused.add(source && shareLimited ? source : "*")
  }

  async take(rows: number, shard: string, source?: string): Promise<Outcome> {
    const step = this.prepare(rows, source)
    if (step.status === "ok") {
      this.consume(rows, step.day)
      return "ok"
    }
    if (step.status !== "need") return step.status
    const response = await ask(this.budget, shard, `/rows/${step.want}`, source)
    if (!response) return "unavailable"
    if (response.status === 429) this.refuse(source, response.headers.has("share-until"), step.day)
    if (!response.ok) return response.status === 429 ? "limit" : "unavailable"
    this.credit(step.want, rows, step.day)
    return "ok"
  }
}

export function wantLease(held: Lease | undefined, bytes: number | "release", expires: number) {
  const end = Math.floor(expires / DAY)
  const need = bytes === "release" ? 0 : bytes + LEASE_BASE
  const step = Math.max(LEASE_STEP, 2 ** Math.floor(Math.log2(Math.max(1, need))) / 8)
  const want: Lease = { bytes: Math.ceil(need / step) * step, until: end + LEASE_SLACK_DAYS }
  const now = Math.floor(Date.now() / DAY)
  const current = held && held.until >= now ? held : undefined
  if (!current && !want.bytes) return undefined
  if (
    bytes !== "release" &&
    current &&
    current.until > end &&
    current.bytes >= want.bytes &&
    current.bytes - want.bytes < Math.max(4 * LEASE_STEP, want.bytes)
  )
    return undefined
  return { want, current }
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
  const plan = wantLease(held, bytes, expires)
  if (!plan) return undefined
  const { want, current } = plan
  if (refuseGrowth && want.bytes > (current?.bytes ?? 0)) return "limit"
  const path = `/lease/${want.bytes}/${want.until}/${current?.bytes ?? 0}/${current?.until ?? 0}`
  const response = await ask(budget, shard, path, source)
  if (!response) return "unavailable"
  if (!response.ok) return response.status === 429 ? "limit" : "unavailable"
  return want
}

// Combine activation, lease update and row reservation into one shard call when possible.
export async function chargeShard(
  budget: Objects,
  shard: string,
  source: string | undefined,
  spec: {
    activate?: boolean
    lease?: { want: Lease; current?: Lease | undefined }
    rows?: number
  },
): Promise<ChargeResult> {
  const response = await ask(
    budget,
    shard,
    "/charge",
    source,
    JSON.stringify({
      ...(spec.activate ? { activate: true } : {}),
      ...(spec.lease
        ? {
            lease: {
              bytes: spec.lease.want.bytes,
              until: spec.lease.want.until,
              prev: spec.lease.current?.bytes ?? 0,
              prevUntil: spec.lease.current?.until ?? 0,
            },
          }
        : {}),
      ...(spec.rows ? { rows: spec.rows } : {}),
    }),
  )
  if (!response) return { ok: false, reason: "unavailable" }
  if (response.ok) return { ok: true, ...(spec.lease ? { lease: spec.lease.want } : {}) }
  if (response.status === 429 || response.status === 507) {
    const reasonHeader = response.headers.get("x-charge-reason")
    const reason: ChargeReason =
      reasonHeader === "activate" ||
      reasonHeader === "storage" ||
      reasonHeader === "r2-storage" ||
      reasonHeader === "rows"
        ? reasonHeader
        : response.status === 507
          ? "storage"
          : "rows"
    const retry = Number(response.headers.get("retry-after"))
    return {
      ok: false,
      reason,
      ...(Number.isFinite(retry) && retry > 0 ? { retryAfter: retry } : {}),
      shareLimited: response.headers.has("share-until"),
    }
  }
  return { ok: false, reason: "unavailable" }
}

export async function r2Account(
  budget: Objects,
  shard: string,
  bytes: number,
  prev: number,
  permit: boolean,
  op?: string,
): Promise<Outcome> {
  const response = await ask(
    budget,
    shard,
    "/r2-archive",
    undefined,
    JSON.stringify({ bytes, prev, permit, ...(op ? { op } : {}) }),
  )
  if (!response) return "unavailable"
  if (response.ok) return "ok"
  return response.status === 429 || response.status === 507 ? "limit" : "unavailable"
}

export async function r2Revert(budget: Objects, shard: string, op: string): Promise<Outcome> {
  const response = await ask(
    budget,
    shard,
    "/r2-archive",
    undefined,
    JSON.stringify({ revert: op }),
  )
  if (!response) return "unavailable"
  if (response.ok) return "ok"
  return response.status === 429 || response.status === 507 ? "limit" : "unavailable"
}
