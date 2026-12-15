// The most a 31-day month can cost when every admission pool is spent in full, every
// day, by an attacker, at the full funding tier. Quantities come from hard limits in
// the code, never from expected traffic; the few wall-time figures that no code can
// bound are listed in ASSUMED. USD at Workers Paid and DigitalOcean list prices.
import { readFileSync } from "node:fs"
import { HTTP_CALLS } from "../src/budget.js"
import { LEASE_SLACK_DAYS, LEASE_STEP, METER_BLOCK } from "../src/meter.js"
import {
  ARCHIVE_STORAGE,
  EXTENDED,
  MESSAGE_CPU_MS,
  ROWS,
  STORAGE,
  TCP_CALLS,
  TCP_SECONDS,
} from "../src/tcp-budget.js"

const DAYS = 31
const SHARDS = 16
const GB = 0.128 // Billed memory of one active Durable Object.
const units = (used: number, included: number, block = 1e6) =>
  Math.ceil(Math.max(0, used - included) / block)

// The relay admits one new connection a second after a burst (infra/tcp/src/limits.rs).
const relay = readFileSync(new URL("../../../infra/tcp/src/limits.rs", import.meta.url), "utf8")
const attempt = /self\.attempts\.spend\(now, (\d+), (\d+), 1\)/.exec(relay)
if (!attempt) throw Error("Relay attempt budget not found")
export const RELAY_BURST = Number(attempt[1])
export const RELAY_PER_SECOND = Number(attempt[2])

// What no code bounds. Each is generous against measurement (bench/, test/).
export const ASSUMED = {
  httpSeconds: 0.25, // one admitted call in its Fleet; CPU is capped at 100 ms
  budgetSeconds: 0.01, // one Budget request: synchronous SQLite only
  alarmSeconds: 0.05, // reschedule or expiry deleteAll
  archiveSeconds: 0.5, // one R2 upload or restore
  gatewayCpuMs: 5, // routing, HMAC and a rate-limit check
  relayRestarts: 4, // each refills the relay's burst
}
// Keep a tenth of the duration inclusion for metering lag (src/report.ts slows at 360k).
export const DURATION_TARGET = 360_000

export function ceiling(mode: "standard" | "extended") {
  const extended = mode === "extended"
  const tcpSeconds = SHARDS * (extended ? EXTENDED.seconds : TCP_SECONDS)
  const upgrades = SHARDS * TCP_CALLS
  const relayAttempts = RELAY_PER_SECOND * 86_400 + (RELAY_BURST * ASSUMED.relayRestarts) / DAYS
  // A Fleet starts only for an admitted HTTP call or TCP upgrade, or for an alarm.
  const admitted = HTTP_CALLS + upgrades
  const meter = (SHARDS * ROWS) / METER_BLOCK // every grant spends at least a block
  const newFleets = Math.min(admitted, meter)
  const liveFleets = (SHARDS * STORAGE) / LEASE_STEP // every fleet leases at least a step
  const renewals = Math.min(admitted, liveFleets / LEASE_SLACK_DAYS) // a lease outlives expiry by 14 days
  const archive = extended ? SHARDS * (EXTENDED.uploads + EXTENDED.activations) : 0
  // Empty fleets schedule expiry only; non-empty extended fleets cool once per 24h cooldown.
  const alarms =
    (extended
      ? Math.min(admitted, SHARDS * EXTENDED.uploads + newFleets)
      : liveFleets / LEASE_SLACK_DAYS) +
    2 * newFleets
  // Active Fleet seconds are bounded per shard; renew in 5s/15s slices (first 1s piggybacked on /tcp).
  const perDay = {
    // Denied signed TCP attempts only touch Budget; unsigned 404 misses only touch Fleet.
    // Only admitted upgrades touch both, so relayAttempts + upgrades bounds total DO requests.
    tcp: relayAttempts + upgrades,
    reservations: tcpSeconds / 5, // initial 1s is piggybacked on /tcp; renewals reserve >= 5s
    inbound: (tcpSeconds * 1000) / MESSAGE_CPU_MS / 20, // each message pays 100 ms
    meter,
    refusals: admitted, // one remembered refusal per Fleet start
    leases: renewals + meter, // a shrink follows a paid growth
    http: 2 * HTTP_CALLS,
    alarms,
    archive,
  }
  const objectRequests = Object.values(perDay).reduce((a, b) => a + b, 0)
  const budgetRequests =
    relayAttempts + perDay.reservations + meter + admitted + perDay.leases + HTTP_CALLS + archive
  const activeSeconds =
    tcpSeconds +
    HTTP_CALLS * ASSUMED.httpSeconds +
    budgetRequests * ASSUMED.budgetSeconds +
    alarms * ASSUMED.alarmSeconds +
    archive * ASSUMED.archiveSeconds
  const rowsWritten =
    SHARDS * ROWS + // metered writes, allocations and lease growth, deletion included
    admitted + // one usage row per admitted call or upgrade
    alarms + // each setAlarm; allocation and deletion rows are metered in ROWS
    2 * perDay.leases + // a renewal or shrink moves bytes between two day buckets
    2 * meter + // a grant writes a reservation and a source share
    (2 * upgrades) / 16 + // TCP admissions reserve blocks of 16
    (2 * tcpSeconds) / 60 + // seconds reserve blocks of 60
    (2 * HTTP_CALLS) / 16 + // HTTP shares reserve blocks of 16
    4 * archive // permit, cold marker, index and usage
  // Postgres handshakes run locally on the relay; only data upgrades invoke the Worker.
  const workerRequests = HTTP_CALLS + relayAttempts
  const month = {
    workerRequests: DAYS * workerRequests,
    workerCpuMs: DAYS * workerRequests * ASSUMED.gatewayCpuMs,
    objectRequests: DAYS * objectRequests,
    gbSeconds: Math.round(DAYS * activeSeconds * GB),
    rowsWritten: Math.round(DAYS * rowsWritten),
    storedGB: (SHARDS * STORAGE) / 1e9,
    r2StoredGB: (SHARDS * ARCHIVE_STORAGE) / 1e9,
    r2ClassA: DAYS * SHARDS * (extended ? EXTENDED.uploads : 0),
    r2ClassB: DAYS * SHARDS * (extended ? EXTENDED.activations : 0),
    relayGiB: (160 * 1024 * 86_400 * DAYS + 2 ** 31 * ASSUMED.relayRestarts) / 2 ** 30,
  }
  const bills = {
    workers: 5 + units(month.workerRequests, 10e6) * 0.3 + units(month.workerCpuMs, 30e6) * 0.02,
    relay: 4 + Math.max(0, month.relayGiB - 500) * 0.01,
    requests: units(month.objectRequests, 1e6) * 0.15,
    duration: units(month.gbSeconds, 400_000) * 12.5,
    rows: units(month.rowsWritten, 50e6) * 1,
    storage: units(month.storedGB, 5, 1) * 0.2,
    archive:
      units(month.r2StoredGB, 10, 1) * 0.0185 +
      units(month.r2ClassA, 1e6) * 4.5 +
      units(month.r2ClassB, 10e6) * 0.36,
  }
  const total = Math.round(Object.values(bills).reduce((a, b) => a + b, 0) * 100) / 100
  return { mode, perDay, month, bills, total }
}

if (import.meta.main)
  for (const mode of ["standard", "extended"] as const)
    console.log(JSON.stringify(ceiling(mode), null, 2))
