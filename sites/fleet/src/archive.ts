import type { DurableObjectStorage, R2Bucket } from "@cloudflare/workers-types"
import { readBounded } from "./body.js"
import { bytes, documents, type FleetState, MAX_STATE } from "./state.js"

export type ArchiveEnv = { FLEET_ARCHIVE?: R2Bucket; ARCHIVE_MIN_BYTES?: string }
export const COLD_AFTER = 2 * 86400000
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
    this.min = env.FLEET_ARCHIVE ? Number(env.ARCHIVE_MIN_BYTES ?? 524288) : Infinity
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
    if (!this.env.FLEET_ARCHIVE) throw Error("Archive binding required")
    await this.env.FLEET_ARCHIVE.delete(this.key)
  }
  private async remove(state: FleetState) {
    if (!state.cold) return
    await this.erase()
    delete state.cold
    this.save(state)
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
    const compressed = await new Response(
      new Blob([raw]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer()
    state.cold = "pending"
    this.save(state)
    await this.storage.sync()
    await this.env.FLEET_ARCHIVE.put(this.key, compressed)
    await this.read(state, digest)
    this.storage.transactionSync(() => {
      state.cold = digest
      this.save(state)
      this.storage.sql.exec("DELETE FROM mockingbird_fleet")
    })
  }
  async thaw(state: FleetState) {
    if (!state.cold) return
    if (state.cold !== "pending") {
      const raw = await this.read(state, state.cold)
      const blobs = documents(this.storage)
      this.storage.transactionSync(() => {
        let offset = 0
        for (const name of Object.keys(state.sizes).sort()) {
          const next = offset + Number(state.sizes[name])
          blobs.write(name, raw.subarray(offset, next))
          offset = next
        }
        state.cold = "pending"
        this.save(state)
      })
      await this.storage.sync()
    }
    await this.remove(state)
  }
}
