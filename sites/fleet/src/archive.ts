import type { DurableObjectStorage, R2Bucket } from "@cloudflare/workers-types"
import { readBounded } from "./body.js"
import { signingKeys } from "./capability.js"
import { r2Account, r2Revert } from "./meter.js"
import { bytes, documents, type FleetState, MAX_STATE, readState } from "./state.js"
import { type Objects, shardFor } from "./tcp-budget.js"

export type ArchiveEnv = {
  FLEET_ARCHIVE?: R2Bucket
  ARCHIVE_MIN_BYTES?: string
  FLEET_RETENTION_DAYS?: string
  FLEET_SIGNING_KEY?: string
  FLEET_PREVIOUS_SIGNING_KEYS?: string
  BUDGET: Objects
}

export const COLD_AFTER = 3600000
export function archiveRetryAt(usedAt: number, now: number, id: string) {
  const dayMs = 86_400_000
  const idleDays = Math.max(0, Math.floor((now - usedAt) / dayMs))
  const stepDays = idleDays >= 10 ? 7 : idleDays >= 2 ? 3 : 1
  const spread = (Number.parseInt(id.slice(-4), 16) || 0) / 65536
  return Math.floor((Math.floor(now / dayMs) + stepDays + spread) * dayMs)
}
const MAGIC = [0x4d, 0x42, 0x46, 0x32] as const // "MBF2"
export const MAX_HEADER = 262_144
export const MAX_ARCHIVE_BYTES = MAX_STATE + 524_288
const utf8 = new TextEncoder()
const pairs = Array.from({ length: 256 }, (_, x) => x.toString(16).padStart(2, "0"))
const toHex = (data: Uint8Array) => {
  let out = ""
  for (const byte of data) out += pairs[byte]
  return out
}
const fromHex = (hex: string) => {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}
const exactBuffer = (data: Uint8Array): ArrayBuffer =>
  data.buffer instanceof ArrayBuffer &&
  data.byteOffset === 0 &&
  data.byteLength === data.buffer.byteLength
    ? data.buffer
    : data.slice().buffer
const opId = () => toHex(crypto.getRandomValues(new Uint8Array(16)))
const hash = async (data: ArrayBuffer) =>
  toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", data)))
const hashBytes = (data: Uint8Array) => hash(exactBuffer(data))

const cachedMacKeys = new Map<string, CryptoKey>()
const MAX_CACHED_MAC_KEYS = 64

export async function keyId(secret: string): Promise<string> {
  return (await hash(exactBuffer(utf8.encode(`fleet-kid-v1/${secret}`)))).slice(0, 8)
}

async function macFor(secret: string | undefined, id: string, envelopeSha256: string) {
  if (!secret) return undefined
  let key = cachedMacKeys.get(secret)
  if (!key) {
    key = await crypto.subtle.importKey(
      "raw",
      utf8.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    )
    if (cachedMacKeys.size >= MAX_CACHED_MAC_KEYS) {
      const oldest = cachedMacKeys.keys().next().value
      if (oldest !== undefined) cachedMacKeys.delete(oldest)
    }
    cachedMacKeys.set(secret, key)
  }
  const sig = await crypto.subtle.sign(
    "HMAC",
    key,
    utf8.encode(`fleet-archive-v2/${id}/${envelopeSha256}`),
  )
  return toHex(new Uint8Array(sig))
}

function equalHex(a: string, b: string) {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export type DeepArchive = {
  admin: Uint8Array
  usedAt: number
  usage: FleetState
  parts: Map<string, Uint8Array>
  digest: string
  compressedBytes: number
}

export type FreezeOutcome =
  | { retryAt: number; evicted?: false; deepSlept?: false }
  | { evicted: true; deepSlept?: false; retryAt?: undefined }
  | { deepSlept: true; evicted?: false; retryAt?: undefined }

type V2Header = {
  format: "emulates.fleet-archive/v2"
  admin: string
  usedAt: number
  usage: FleetState
  payloadSha256: string
}

// One private object per Fleet. A durable pending marker precedes upload.
// Only a verified, complete object can become authoritative. All calls run
// under the Fleet input gate, never in a background flush.
export class Archive {
  readonly min: number
  readonly enabled: boolean
  readonly permanentMode: boolean
  readonly id: string
  private readonly keyV1: string
  private readonly keyV2: string

  constructor(
    private storage: DurableObjectStorage,
    private env: ArchiveEnv,
    keyOrId: string,
  ) {
    this.id = keyOrId.startsWith("fleet/v1/") ? keyOrId.slice("fleet/v1/".length) : keyOrId
    this.keyV1 = `fleet/v1/${this.id}`
    this.keyV2 = `fleet/v2/${this.id}`
    this.enabled = Boolean(env.FLEET_ARCHIVE)
    this.permanentMode = env.FLEET_RETENTION_DAYS === "forever"
    const fallbackMin =
      env.FLEET_RETENTION_DAYS === "forever"
        ? 1
        : env.FLEET_RETENTION_DAYS === "45"
          ? 16384
          : 524288
    const min = Number(env.ARCHIVE_MIN_BYTES ?? fallbackMin)
    this.min = env.FLEET_ARCHIVE && Number.isSafeInteger(min) && min > 0 ? min : Infinity
  }

  private shardOf(state?: FleetState) {
    return state?.shard ?? shardFor(this.id)
  }

  isPermanent(state: FleetState, nonEmpty = bytes(state) > 0) {
    return (
      this.enabled &&
      nonEmpty &&
      (state.retentionDays === 0 ||
        (this.permanentMode && (state.retentionDays === undefined || state.retentionDays === 45)))
    )
  }

  nextAlarm(now: number, state: FleetState, pendingBytes = bytes(state)) {
    const day = 86_400_000
    const expiry = now + (state.retentionDays || 7) * day
    if (!Number.isFinite(this.min) || pendingBytes < this.min) return expiry
    const coolAt = Math.max(now + COLD_AFTER, (state.archivedAt ?? 0) + day)
    return this.isPermanent(state, pendingBytes > 0) ? coolAt : Math.min(coolAt, expiry)
  }

  async permit(action: "archive" | "activate", state?: FleetState) {
    return this.env.BUDGET.getByName(this.shardOf(state)).fetch(
      new Request(`https://fleet.emulates.dev/${action}`),
    )
  }

  private async readV1(state: FleetState, digest: string) {
    const value = await this.env.FLEET_ARCHIVE?.get(this.keyV1)
    if (!value || value.size > MAX_ARCHIVE_BYTES) throw Error("Archive unavailable")
    const compressed = await value.arrayBuffer()
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"))
    const blob = await readBounded(stream, MAX_STATE, 5000)
    if (typeof blob === "string" || blob.size !== bytes(state))
      throw Error("Archive length mismatch")
    const raw = await blob.arrayBuffer()
    if ((await hash(raw)) !== digest) throw Error("Archive checksum mismatch")
    return new Uint8Array(raw)
  }

  private splitParts(usage: FleetState, raw: Uint8Array) {
    const parts = new Map<string, Uint8Array>()
    let offset = 0
    for (const name of Object.keys(usage.sizes).sort()) {
      const next = offset + Number(usage.sizes[name])
      parts.set(name, raw.subarray(offset, next))
      offset = next
    }
    return parts
  }

  private async decodeV2(
    compressed: ArrayBuffer,
    compressedBytes: number,
    meta?: Record<string, string>,
    expectedDigest?: string,
  ): Promise<DeepArchive> {
    if (meta?.v !== undefined && meta.v !== "2") throw Error("Unsupported archive version")
    if (meta?.enc !== undefined && meta.enc !== "gzip")
      throw Error("Unsupported archive compression")
    const envelopeSha256 = await hash(compressed)
    if (meta?.sha256 && !equalHex(meta.sha256, envelopeSha256))
      throw Error("Archive envelope checksum mismatch")
    const keys = signingKeys(this.env.FLEET_SIGNING_KEY, this.env.FLEET_PREVIOUS_SIGNING_KEYS)
    const allowUnsignedPinned = Boolean(expectedDigest && !meta?.mac)
    if (keys.length > 0 && !allowUnsignedPinned) {
      if (!meta?.mac) throw Error("Archive authenticity mismatch")
      const preferred: string[] = []
      const rest: string[] = []
      for (const secret of keys) {
        if (meta.kid && (await keyId(secret)) === meta.kid) preferred.push(secret)
        else rest.push(secret)
      }
      let matched = false
      for (const secret of [...preferred, ...rest]) {
        const expectedMac = await macFor(secret, this.id, envelopeSha256)
        if (expectedMac && equalHex(meta.mac, expectedMac)) {
          matched = true
          break
        }
      }
      if (!matched) throw Error("Archive authenticity mismatch")
    }
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"))
    const blob = await readBounded(stream, MAX_ARCHIVE_BYTES, 5000)
    if (typeof blob === "string") throw Error("Archive invalid")
    const raw = new Uint8Array(await blob.arrayBuffer())
    if (
      raw.length < 8 ||
      raw[0] !== MAGIC[0] ||
      raw[1] !== MAGIC[1] ||
      raw[2] !== MAGIC[2] ||
      raw[3] !== MAGIC[3]
    )
      throw Error("Invalid archive header")
    const headerLen = new DataView(raw.buffer, raw.byteOffset, 8).getUint32(4)
    if (headerLen < 2 || headerLen > MAX_HEADER || 8 + headerLen > raw.length)
      throw Error("Invalid archive header length")
    const header = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(raw.subarray(8, 8 + headerLen)),
    ) as V2Header
    if (
      !header ||
      typeof header !== "object" ||
      header.format !== "emulates.fleet-archive/v2" ||
      typeof header.admin !== "string" ||
      (header.admin !== "" && !/^[a-f0-9]{64}$/.test(header.admin)) ||
      (!expectedDigest && header.admin === "") ||
      !Number.isSafeInteger(header.usedAt) ||
      header.usedAt < 0 ||
      !header.usage ||
      typeof header.usage !== "object" ||
      Array.isArray(header.usage) ||
      typeof header.payloadSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(header.payloadSha256) ||
      (expectedDigest !== undefined && header.payloadSha256 !== expectedDigest)
    )
      throw Error("Invalid archive metadata")
    const usage = readState(JSON.stringify(header.usage))
    const payload = raw.subarray(8 + headerLen)
    if (payload.length !== bytes(usage)) throw Error("Archive length mismatch")
    if ((await hashBytes(payload)) !== header.payloadSha256)
      throw Error("Archive checksum mismatch")
    return {
      admin: header.admin ? fromHex(header.admin) : new Uint8Array(0),
      usedAt: header.usedAt,
      usage,
      parts: this.splitParts(usage, payload),
      digest: header.payloadSha256,
      compressedBytes,
    }
  }

  private cached: { digest: string; parts: Map<string, Uint8Array> } | undefined
  private deepCache: DeepArchive | undefined
  private deepMissing = false

  deepState(): DeepArchive | undefined {
    return this.deepCache
  }

  clearDeep() {
    this.deepCache = undefined
    this.deepMissing = false
  }

  async loadDeep(expectedDigest?: string): Promise<DeepArchive | undefined> {
    if (this.deepCache) {
      if (expectedDigest !== undefined && this.deepCache.digest !== expectedDigest)
        throw Error("Archive checksum mismatch")
      return this.deepCache
    }
    if (this.deepMissing || !this.env.FLEET_ARCHIVE) return undefined
    const value = await this.env.FLEET_ARCHIVE.get(this.keyV2)
    if (!value) {
      this.deepMissing = true
      return undefined
    }
    if (value.size > MAX_ARCHIVE_BYTES) throw Error("Archive unavailable")
    const compressed = await value.arrayBuffer()
    const deep = await this.decodeV2(compressed, value.size, value.customMetadata, expectedDigest)
    this.deepCache = deep
    this.deepMissing = false
    return deep
  }

  private save(state: FleetState) {
    this.storage.sql.exec("UPDATE fleet SET usage=?", JSON.stringify(state))
  }

  async erase(r2Bytes = 0, shard?: string, op?: string) {
    this.cached = undefined
    this.clearDeep()
    if (!this.env.FLEET_ARCHIVE) throw Error("Archive binding required")
    await Promise.all([
      this.env.FLEET_ARCHIVE.delete(this.keyV2),
      this.env.FLEET_ARCHIVE.delete(this.keyV1),
    ])
    if (r2Bytes > 0) {
      const outcome = await r2Account(
        this.env.BUDGET,
        shard ?? shardFor(this.id),
        0,
        r2Bytes,
        false,
        op,
      )
      if (outcome !== "ok") throw Error("R2 accounting unavailable")
    }
  }

  private async remove(state: FleetState) {
    if (state.r2Op) {
      const rv = await r2Revert(this.env.BUDGET, this.shardOf(state), state.r2Op)
      if (rv !== "ok") throw Error("R2 accounting unavailable")
      delete state.r2Op
      delete state.r2Pending
      this.save(state)
      await this.storage.sync()
    }
    if (!state.cold && !state.backing && !state.r2Bytes && !state.r2EraseOp) return
    if ((state.r2Bytes ?? 0) > 0 && !state.r2EraseOp) {
      state.r2EraseOp = opId()
      this.save(state)
      await this.storage.sync()
    }
    await this.erase(state.r2Bytes ?? 0, this.shardOf(state), state.r2EraseOp)
    delete state.cold
    delete state.backing
    delete state.r2Bytes
    delete state.r2EraseOp
    delete state.r2Op
    delete state.r2Pending
    delete state.archiveVersion
    this.save(state)
    await this.storage.sync()
  }

  private async discardBacking(state: FleetState) {
    if (state.backing || state.r2Op || state.r2EraseOp) await this.remove(state)
  }

  async freeze(
    state: FleetState,
    adminBytes?: Uint8Array,
    usedAt = Date.now(),
    deepSleep = false,
  ): Promise<FreezeOutcome | undefined> {
    if (state.cold === "pending" || state.r2Op || state.r2EraseOp) await this.remove(state)
    if (state.cold || !this.env.FLEET_ARCHIVE || bytes(state) < this.min || !bytes(state)) return
    // Check cooldown early before reading SQLite partitions when no verified backing exists.
    if (!state.backing && state.archivedAt && Date.now() - state.archivedAt < 86400000)
      return { retryAt: state.archivedAt + 86400000 }
    const blobs = documents(this.storage)
    const raw = new Uint8Array(bytes(state))
    let offset = 0
    for (const name of Object.keys(state.sizes).sort()) {
      const part = blobs.read(name)
      if (!part || part.length !== state.sizes[name]) throw Error("Missing archive source")
      raw.set(part, offset)
      offset += part.length
    }
    const digest = await hash(raw.buffer)
    // A read-only wake reuses the same bytes. Always verify that the object
    // still exists and is intact before dropping the local source.
    if (state.backing === digest) {
      if (state.archiveVersion === 2) {
        this.clearDeep()
        const verified = await this.loadDeep(digest)
        if (!verified || verified.digest !== digest) throw Error("Archive verification failed")
        if (!deepSleep) {
          this.evict(state, digest)
          return { evicted: true }
        }
        // Only reuse the archive for deep sleep if permanent retention is already recorded in it.
        if (verified.usage.retentionDays === 0) return { deepSlept: true }
      } else if (state.archiveVersion === 1 || state.archiveVersion === undefined) {
        if (!deepSleep) {
          await this.readV1(state, digest)
          this.evict(state, digest)
          return { evicted: true }
        }
      } else throw Error("Unsupported archive version")
    }
    if (state.archivedAt && Date.now() - state.archivedAt < 86400000)
      return { retryAt: state.archivedAt + 86400000 }
    if (deepSleep && adminBytes?.length !== 32) throw Error("Deep sleep requires admin key")
    const wasV1 = state.archiveVersion === 1 || (Boolean(state.backing) && !state.archiveVersion)
    const prevR2 = state.r2Bytes ?? 0
    const archivedAt = Date.now()
    const shard = this.shardOf(state)
    const cleanUsage: FleetState = {
      ...state,
      shard,
      archivedAt,
      archiveVersion: 2,
      // Only permanent fleets deep-sleep. Record it in the archive itself so a later
      // retention mode change can never expire data that was promised to persist.
      ...(deepSleep ? { retentionDays: 0 } : {}),
    }
    delete cleanUsage.cold
    delete cleanUsage.backing
    delete cleanUsage.lease
    delete cleanUsage.r2Bytes
    delete cleanUsage.r2Op
    delete cleanUsage.r2Pending
    delete cleanUsage.r2EraseOp
    const headerBytes = utf8.encode(
      JSON.stringify({
        format: "emulates.fleet-archive/v2",
        admin: adminBytes ? toHex(adminBytes) : "",
        usedAt,
        usage: cleanUsage,
        payloadSha256: digest,
      } satisfies V2Header),
    )
    if (headerBytes.length > MAX_HEADER) throw Error("Archive header exceeds limit")
    const envelope = new Uint8Array(8 + headerBytes.length + raw.length)
    envelope.set(MAGIC, 0)
    new DataView(envelope.buffer).setUint32(4, headerBytes.length)
    envelope.set(headerBytes, 8)
    envelope.set(raw, 8 + headerBytes.length)
    const compressed = await new Response(
      new Blob([envelope]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer()
    const envelopeSha256 = await hash(compressed)
    const mac = await macFor(this.env.FLEET_SIGNING_KEY, this.id, envelopeSha256)
    const kid =
      this.env.FLEET_SIGNING_KEY && mac ? await keyId(this.env.FLEET_SIGNING_KEY) : undefined
    const prevBacking = state.backing
    const op = opId()
    // Persist the idempotency token and pending marker before contacting Budget so a
    // crash between RPC commit and SQLite sync always reverts or reconciles cleanly.
    state.cold = "pending"
    state.shard = shard
    state.r2Op = op
    state.r2Pending = compressed.byteLength
    delete state.backing
    this.save(state)
    await this.storage.sync()
    const admission = await r2Account(
      this.env.BUDGET,
      shard,
      compressed.byteLength,
      prevR2,
      true,
      op,
    )
    if (admission !== "ok") {
      try {
        const rv = await r2Revert(this.env.BUDGET, shard, op)
        if (rv === "ok") {
          if (prevBacking) state.backing = prevBacking
          delete state.cold
          delete state.r2Op
          delete state.r2Pending
          this.save(state)
          await this.storage.sync()
        }
      } catch {
        /* keep pending r2Op so recovery reverts if Budget committed before timeout */
      }
      return { retryAt: archiveRetryAt(usedAt, Date.now(), this.id) }
    }
    try {
      await this.env.FLEET_ARCHIVE.put(this.keyV2, compressed, {
        customMetadata: {
          v: "2",
          enc: "gzip",
          sha256: envelopeSha256,
          ...(mac ? { mac } : {}),
          ...(kid ? { kid } : {}),
        },
      })
      this.clearDeep()
      const verified = await this.loadDeep(digest)
      if (!verified || verified.digest !== digest) throw Error("Archive verification failed")
    } catch (error) {
      try {
        const rv = await r2Revert(this.env.BUDGET, shard, op)
        if (rv === "ok") {
          delete state.r2Op
          delete state.r2Pending
          this.save(state)
          await this.storage.sync()
        }
      } catch {
        /* keep pending r2Op so recovery reverts what was accounted */
      }
      throw error
    }
    if (wasV1) {
      try {
        await this.env.FLEET_ARCHIVE.delete(this.keyV1)
      } catch {
        /* v2 is verified and authoritative */
      }
    }
    state.archivedAt = archivedAt
    state.r2Bytes = compressed.byteLength
    state.archiveVersion = 2
    delete state.r2Op
    delete state.r2Pending
    if (deepSleep) {
      // Keep cold="pending" with the committed r2Bytes until deleteAll() runs after lease release.
      this.save(state)
      await this.storage.sync()
      return { deepSlept: true }
    }
    this.evict(state, digest)
    return { evicted: true }
  }

  private evict(state: FleetState, digest: string) {
    this.cached = undefined
    this.storage.transactionSync(() => {
      delete state.backing
      state.cold = digest
      this.save(state)
      this.storage.sql.exec("DROP TABLE IF EXISTS emulates_fleet")
    })
  }

  async thaw(state: FleetState) {
    if (!state.cold && !state.r2Op && !state.r2EraseOp) return
    if (state.cold === "pending" || (!state.cold && (state.r2Op || state.r2EraseOp))) {
      // An interrupted freeze or remove never removed the local copy, so serve it even
      // while R2 is down. The marker stays until the alarm or a later access cleans up.
      try {
        await this.remove(state)
      } catch {
        /* the local copy is authoritative */
      }
      return
    }
    if (!state.cold) return
    if (state.archiveVersion === 2) {
      const deep = await this.loadDeep(state.cold)
      if (!deep || deep.digest !== state.cold) throw Error("Archive checksum mismatch")
      return deep.parts
    }
    if (state.archiveVersion !== 1 && state.archiveVersion !== undefined)
      throw Error("Unsupported archive version")
    if (this.cached?.digest !== state.cold) {
      const raw = await this.readV1(state, state.cold)
      this.cached = { digest: state.cold, parts: this.splitParts(state, raw) }
    }
    return this.cached.parts
  }

  // Caller owns the transaction publishing both changed data and metadata.
  // Do not rewrite the old version of the partition about to be replaced.
  promote(state: FleetState, replacing?: string, deep?: DeepArchive) {
    // A pending marker means every partition is still local: nothing to restore.
    if ((!state.cold || state.cold === "pending") && !deep) return
    const parts = deep
      ? deep.parts
      : state.cold && this.deepCache && this.deepCache.digest === state.cold
        ? this.deepCache.parts
        : state.cold && this.cached && this.cached.digest === state.cold
          ? this.cached.parts
          : undefined
    if (!parts) throw Error("Missing verified archive")
    const blobs = documents(this.storage)
    for (const [name, data] of parts) {
      if (name !== replacing) blobs.write(name, data)
    }
    const nextBacking = deep ? deep.digest : state.cold
    if (nextBacking !== undefined) state.backing = nextBacking
    else delete state.backing
    delete state.cold
    this.cached = undefined
    this.clearDeep()
  }

  async forReset(state: FleetState) {
    if (state.cold || state.r2Op || state.r2EraseOp) await this.thaw(state)
    if (state.cold) {
      this.storage.transactionSync(() => {
        this.promote(state)
        this.save(state)
      })
      await this.storage.sync()
    }
    await this.discardBacking(state)
  }
}
