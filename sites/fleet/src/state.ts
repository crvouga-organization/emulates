import type { DurableObjectStorage } from "@cloudflare/workers-types"
import { durableObjectStorage } from "@crvouga/emulates-fleet/cloudflare"
import type { FleetPersistence, ServiceState } from "@crvouga/emulates-fleet/in-process"
import { registeredSchemaVersion } from "@crvouga/emulates-runtime/service"

export const MAX_STATE = 5_000_000
export const CHUNK_BYTES = 128 * 1024
export const namespacePattern = /^[A-Za-z0-9_.-]{1,64}$/
const format = "emulates.hosted-fleet/v1"

// A single transaction publishes the index and its changed service document.
// Keep the original scalar fields readable during rolling deployments.
export type FleetState = {
  template?: string
  cold?: string
  // A verified cold copy retained across a read-only wake.
  backing?: string
  archivedAt?: number
  retentionDays?: number
  // Shard selector, R2 compressed bytes, and archive envelope version.
  shard?: string
  r2Bytes?: number
  r2Op?: string
  r2Pending?: number
  r2EraseOp?: string
  archiveVersion?: 1 | 2
  // Stored bytes leased from the shard until a UTC day (see meter.ts).
  lease?: { bytes: number; until: number }
  format: typeof format
  day: number
  daily: number
  minute: number
  calls: number
  writes: number
  namespaces: string[]
  sizes: Record<string, number>
  // Only documents inherited from the unversioned index may have a null digest.
  hashes: Record<string, string | null>
}

export function initialState(): FleetState {
  return {
    format,
    day: 0,
    daily: 0,
    minute: 0,
    calls: 0,
    writes: 0,
    namespaces: [],
    sizes: {},
    hashes: {},
  }
}

export const bytes = (state: FleetState) => Object.values(state.sizes).reduce((a, b) => a + b, 0)
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)

// The initial release had no format or digests. Upgrade the index without
// loading cold partitions. Each old document gets its digest on its next write.
export function readState(text: string): FleetState {
  const parsed: unknown = JSON.parse(text)
  if (!record(parsed)) throw new Error("Invalid hosted fleet index")
  const state = parsed as FleetState
  if (typeof state.format === "string" && /^[a-z]+\.hosted-fleet\/v1$/.test(state.format))
    state.format = format
  if (state.format === undefined) {
    if (Object.hasOwn(state, "hashes")) throw new Error("Missing hosted fleet format")
    if (!record(state.sizes)) throw new Error("Invalid hosted fleet index")
    state.format = format
    state.hashes = Object.fromEntries(Object.keys(state.sizes).map((key) => [key, null]))
  }
  if (
    state.format !== format ||
    (state.retentionDays !== undefined &&
      (!Number.isSafeInteger(state.retentionDays) ||
        state.retentionDays < 0 ||
        state.retentionDays > 3650)) ||
    (state.archiveVersion !== undefined && ![1, 2].includes(state.archiveVersion)) ||
    (state.backing !== undefined && !/^[a-f0-9]{64}$/.test(state.backing)) ||
    (state.archivedAt !== undefined && !Number.isSafeInteger(state.archivedAt)) ||
    (state.cold !== undefined && !/^(pending|[a-f0-9]{64})$/.test(state.cold)) ||
    ![state.day, state.daily, state.minute, state.calls, state.writes].every(
      (n) => Number.isSafeInteger(n) && n >= 0,
    ) ||
    !Array.isArray(state.namespaces) ||
    state.namespaces.some((n) => typeof n !== "string" || !namespacePattern.test(n)) ||
    new Set(state.namespaces).size !== state.namespaces.length ||
    !record(state.sizes) ||
    !record(state.hashes) ||
    Object.entries(state.sizes).some(
      ([key, size]) =>
        !Number.isSafeInteger(size) ||
        size <= 0 ||
        !/^[A-Za-z0-9_.-]{1,64}\/[a-z0-9-]+$/.test(key) ||
        !state.namespaces.includes(key.slice(0, key.indexOf("/"))),
    )
  )
    throw new Error("Invalid hosted fleet index")
  // A malformed lease is only bookkeeping: drop it and lease again.
  if (
    state.lease !== undefined &&
    !(
      record(state.lease) &&
      Number.isSafeInteger(state.lease.bytes) &&
      state.lease.bytes >= 0 &&
      Number.isSafeInteger(state.lease.until) &&
      state.lease.until >= 0
    )
  )
    delete state.lease
  if (
    state.shard !== undefined &&
    (typeof state.shard !== "string" || !/^tcp-[a-f0-9]{1,4}$/.test(state.shard))
  )
    delete state.shard
  if (
    state.r2Bytes !== undefined &&
    (typeof state.r2Bytes !== "number" || !Number.isSafeInteger(state.r2Bytes) || state.r2Bytes < 0)
  )
    delete state.r2Bytes
  if (
    state.r2Op !== undefined &&
    (typeof state.r2Op !== "string" || !/^[a-f0-9-]{8,64}$/.test(state.r2Op))
  )
    delete state.r2Op
  if (
    state.r2EraseOp !== undefined &&
    (typeof state.r2EraseOp !== "string" || !/^[a-f0-9-]{8,64}$/.test(state.r2EraseOp))
  )
    delete state.r2EraseOp
  if (
    state.r2Pending !== undefined &&
    (typeof state.r2Pending !== "number" ||
      !Number.isSafeInteger(state.r2Pending) ||
      state.r2Pending < 0)
  )
    delete state.r2Pending
  // An older deployment may have reset a namespace without clearing digests.
  for (const key of Object.keys(state.hashes))
    if (!Object.hasOwn(state.sizes, key)) delete state.hashes[key]
  return state
}

export function documents(storage: DurableObjectStorage) {
  // Bound the amount replaced for a small update in a large document. The
  // original 1 MiB chunks concatenate identically and need no eager rewrite.
  return durableObjectStorage(storage, { chunkBytes: CHUNK_BYTES })
}

/** One emulator can answer under several hosted names: each sign-in provider is the OAuth one. */
const emulatorName = (name: string) => (name.startsWith("oauth-") ? "oauth" : name)

function validate(name: string, state: Readonly<ServiceState>, phase: "save" | "restore") {
  // Public services have one internal namespace and no admin replay log.
  // The runtime validates individual records, sequences, clocks and webhooks.
  const snapshot = state.namespaces.default
  const runtimeName = emulatorName(name)
  const current =
    registeredSchemaVersion(name) !== undefined ? registeredSchemaVersion(runtimeName) : undefined
  if (
    current === undefined ||
    Object.keys(state.namespaces).length !== 1 ||
    !record(snapshot) ||
    snapshot.format !== "emulates.snapshot/v1" ||
    snapshot.service !== runtimeName ||
    (snapshot.schemaVersion !== undefined &&
      (!Number.isSafeInteger(snapshot.schemaVersion) ||
        Number(snapshot.schemaVersion) < 1 ||
        Number(snapshot.schemaVersion) > current)) ||
    (phase === "save" && snapshot.schemaVersion !== current) ||
    !Array.isArray(snapshot.records) ||
    !Array.isArray(snapshot.sequences) ||
    state.settings.length ||
    Object.keys(state.snapshots).length
  )
    throw new Error("Unexpected hosted service state")
}

export type Change = { data: Uint8Array; hash: string }

export function partition(
  storage: DurableObjectStorage,
  key: string,
  name: string,
  size: number | undefined,
  expected: string | null | undefined,
  archived?: Uint8Array,
) {
  const blobs = documents(storage)
  let staged: Change | undefined
  let hash: string | undefined
  let restoreFailed = false
  const persistence: FleetPersistence = {
    manual: true,
    compression: "none",
    onError(_error, { phase }) {
      if (phase === "restore") restoreFailed = true
    },
    validateState(service, state, context) {
      if (service !== name) throw new Error("Unexpected service")
      validate(name, state, context.phase)
      if (context.phase === "restore") {
        if (expected !== null && expected !== context.sha256)
          throw new Error("Snapshot digest mismatch")
      } else hash = context.sha256
    },
    storage: {
      list: () => (size === undefined ? [] : [name]),
      read(service) {
        const data = archived ?? blobs.read(key)
        if (service !== name || !data || data.length !== size)
          throw new Error("Incomplete hosted snapshot")
        return data
      },
      write(service, data) {
        if (service !== name || !hash || staged) throw new Error("Unexpected snapshot write")
        staged = { data, hash }
        hash = undefined
      },
      delete() {
        throw new Error("Unexpected snapshot deletion")
      },
    },
  }
  return {
    persistence,
    failed: () => restoreFailed,
    take() {
      const change = staged
      staged = undefined
      return change
    },
  }
}
