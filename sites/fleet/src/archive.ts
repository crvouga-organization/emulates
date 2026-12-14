import type { DurableObjectStorage, R2Bucket } from "@cloudflare/workers-types"
import { readBounded } from "./body.js"
import { bytes, documents, type FleetState, MAX_STATE } from "./state.js"
import { type Objects, shardFor } from "./tcp-budget.js"

export type ArchiveEnv = { FLEET_ARCHIVE?: R2Bucket; ARCHIVE_MIN_BYTES?: string; BUDGET: Objects }
export const COLD_AFTER = 3600000
const hash = async (data: ArrayBuffer) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", data)), (v) =>
    v.toString(16).padStart(2, "0"),
  ).join("")

// One private object per Fleet. A durable pending marker precedes upload.
// Only a verified, complete object can become authoritative. All calls run
// under the Fleet input gate, never in a background flush.
export class Archive {
  readonly min: number
  constructor(
    private storage: DurableObjectStorage,
    private env: ArchiveEnv,
    private key: string,
  ) {
    const min = Number(env.ARCHIVE_MIN_BYTES ?? 524288)
    this.min = env.FLEET_ARCHIVE && Number.isSafeInteger(min) && min > 0 ? min : Infinity
  }
  async permit(action: "archive" | "activate") {
    const shard = shardFor(this.key.slice(this.key.lastIndexOf("/") + 1))
    return this.env.BUDGET.getByName(shard).fetch(
      new Request(`https://fleet.mockingbird.codes/${action}`),
    )
  }
  private async read(state: FleetState, digest: string) {
    const value = await this.env.FLEET_ARCHIVE?.get(this.key)
    if (!value || value.size > MAX_STATE + 65536) throw Error("Archive unavailable")
    const compressed = await value.arrayBuffer()
    const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip"))
    const blob = await readBounded(stream, MAX_STATE, 5000)
    if (typeof blob === "string" || blob.size !== bytes(state))
      throw Error("Archive length mismatch")
    const raw = await blob.arrayBuffer()
    if ((await hash(raw)) !== digest) throw Error("Archive checksum mismatch")
    return new Uint8Array(raw)
  }
  private save(state: FleetState) {
    this.storage.sql.exec("UPDATE fleet SET usage=?", JSON.stringify(state))
  }
  async erase() {
    this.cached = undefined
    if (!this.env.FLEET_ARCHIVE) throw Error("Archive binding required")
    await this.env.FLEET_ARCHIVE.delete(this.key)
  }
  private async remove(state: FleetState) {
    if (!state.cold && !state.backing) return
    await this.erase()
    delete state.cold
    delete state.backing
    this.save(state)
  }
  private async discardBacking(state: FleetState) {
    if (state.backing) await this.remove(state)
  }
  async freeze(state: FleetState) {
    if (state.cold === "pending") await this.remove(state)
    if (state.cold || !this.env.FLEET_ARCHIVE || bytes(state) < this.min || !bytes(state)) return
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
      await this.read(state, digest)
      this.evict(state, digest)
      return
    }
    if (state.archivedAt && Date.now() - state.archivedAt < 86400000)
      return state.archivedAt + 86400000
    const admission = await this.permit("archive")
    if (!admission.ok) {
      // Spread retries across the following UTC day without a central sweep.
      const spread = Number.parseInt(this.key.slice(-4), 16) / 65536
      return Math.floor((Math.floor(Date.now() / 86400000) + 1 + spread) * 86400000)
    }
    const compressed = await new Response(
      new Blob([raw]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer()
    state.cold = "pending"
    delete state.backing
    this.save(state)
    await this.storage.sync()
    await this.env.FLEET_ARCHIVE.put(this.key, compressed)
    await this.read(state, digest)
    state.archivedAt = Date.now()
    this.evict(state, digest)
    return undefined
  }
  private evict(state: FleetState, digest: string) {
    this.cached = undefined
    this.storage.transactionSync(() => {
      delete state.backing
      state.cold = digest
      this.save(state)
      this.storage.sql.exec("DROP TABLE mockingbird_fleet")
    })
  }
  // Read through the verified image without reproducing it in SQLite.
  // A hibernated socket can reopen directly, without an HTTP activation.
  private cached: { digest: string; parts: Map<string, Uint8Array> } | undefined

  async thaw(state: FleetState) {
    if (!state.cold) return
    if (state.cold === "pending") {
      await this.remove(state)
      return
    }
    if (this.cached?.digest !== state.cold) {
      const raw = await this.read(state, state.cold)
      const parts = new Map<string, Uint8Array>()
      let offset = 0
      for (const name of Object.keys(state.sizes).sort()) {
        const next = offset + Number(state.sizes[name])
        parts.set(name, raw.subarray(offset, next))
        offset = next
      }
      this.cached = { digest: state.cold, parts }
    }
    return this.cached.parts
  }

  // Caller owns the transaction publishing both changed data and metadata.
  // Do not rewrite the old version of the partition about to be replaced.
  promote(state: FleetState, replacing?: string) {
    if (!state.cold) return
    if (this.cached?.digest !== state.cold) throw Error("Missing verified archive")
    const blobs = documents(this.storage)
    for (const [name, data] of this.cached.parts) {
      if (name !== replacing) blobs.write(name, data)
    }
    this.cached = undefined
    state.backing = state.cold
    delete state.cold
  }

  async forReset(state: FleetState) {
    if (state.cold) await this.thaw(state)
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
