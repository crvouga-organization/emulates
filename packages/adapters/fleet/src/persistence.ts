import type { InProcessRuntime } from "./in-process.js"
import { type AdminChange, type Setting, SettingsLog } from "./settings.js"

type Awaitable<T> = T | Promise<T>

/**
 * Where a fleet keeps what its emulators hold: named blobs. One per service, plus one (its name
 * starts with a dot) for the fleet's own checkpoints and clocks. `durableObjectStorage` in
 * `@crvouga/emulates-fleet/cloudflare` is one; a directory or a bucket works as well.
 */
export type FleetStorage = {
  list(): Awaitable<string[]>
  read(name: string): Awaitable<Uint8Array | undefined>
  /** Replace the blob. Must be atomic: a reader sees the old one or the new one. */
  write(name: string, bytes: Uint8Array): Awaitable<void>
  delete(name: string): Awaitable<void>
}

export type FleetPersistence = {
  storage: FleetStorage
  /** Validate the shared document before a write or before applying any restored
   * settings. The digest covers uncompressed UTF-8, independent of storage encoding. */
  validateState?(
    name: string,
    state: Readonly<ServiceState>,
    context: {
      phase: "save" | "restore"
      sha256: string
    },
  ): Awaitable<void>
  /**
   * Save this long after a change. Default 1000 ms. Saving rewrites an emulator's whole state, so
   * a large one is saved less often: at most about 5% of the time goes to saving.
   */
  delayMs?: number
  /** Only save on explicit flush/dispose. Hosts must flush before acknowledging changes. */
  manual?: boolean
  /** Store raw UTF-8 JSON instead of gzip to trade storage for CPU. Default gzip. */
  compression?: "gzip" | "none"
  /**
   * Largest saved (encoded) state of one emulator. Past it the emulator answers `507` to
   * everything but its admin API, so a reset can empty it. Default: no limit.
   */
  maxBytes?: number
  /**
   * When saved state cannot be read back, usually because an upgraded emulator changed its
   * format: `"fail"` (the default) answers `503` and keeps what was saved; `"empty"` starts the
   * emulator from its boot state, and the next save replaces what could not be read.
   */
  onRestoreError?: "fail" | "empty"
  /** Told about a failed save or restore. Default `console.error`. */
  onError?(error: unknown, context: { service: string; phase: "save" | "restore" }): void
  /** Keep the host alive until a scheduled save is done: `ctx.waitUntil` in a Worker. */
  waitUntil?(work: Promise<unknown>): void
}

export class FleetStateTooLarge extends Error {
  override readonly name = "FleetStateTooLarge"
  constructor(service: string, bytes: number, limit: number) {
    super(`${service} holds ${bytes} bytes of encoded state; the limit is ${limit}`)
  }
}

export type ServiceState = {
  format: "emulates.service-state/v1"
  version: string
  namespaces: Record<string, unknown>
  snapshots: Record<string, Record<string, unknown>>
  settings: Setting[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const serviceFields = new Set(["format", "version", "namespaces", "snapshots", "settings"])

// Native engines own their payloads. A v1 reader must not drop new envelope
// fields while decoding and re-encoding a known native format.
const nativeFields = new Map([
  ["emulates.postgres/v1", ["format", "databases", "clock", "faults"]],
  ["emulates.sqlite/v1", ["format", "bytes", "clock"]],
  ["emulates.redis/v1", ["format", "data"]],
  ["emulates.mounts/v1", ["format", "mounts"]],
])
function checkParticipant(document: unknown) {
  if (!isRecord(document) || typeof document.format !== "string") return
  const fields = nativeFields.get(document.format)
  if (!fields) return
  if (Object.keys(document).some((key) => !fields.includes(key)))
    throw new Error("Unknown participant fields")
  if (document.format === "emulates.postgres/v1" && Array.isArray(document.databases)) {
    const seen = new Set<string>()
    for (const db of document.databases) {
      if (
        !isRecord(db) ||
        typeof db.name !== "string" ||
        seen.has(db.name) ||
        Object.keys(db).some((key) => key !== "name" && key !== "bytes")
      )
        throw new Error("Invalid database entry")
      seen.add(db.name)
    }
  }
  if (document.format === "emulates.mounts/v1" && isRecord(document.mounts))
    for (const child of Object.values(document.mounts)) checkParticipant(child)
}

// Read old blobs without interpreting the package release as a schema. Validate
// replay commands before allowing any of them to touch the fresh instance.
function readService(text: string, prefix: string): ServiceState {
  const adminPath = (path: string) => {
    const { pathname } = new URL(`http://fleet.internal${path}`)
    return pathname === prefix || pathname.startsWith(`${prefix}/`)
  }
  const state = JSON.parse(text) as ServiceState
  // Older v1 documents share the same namespace prefix on both envelopes.
  // Normalize envelope metadata only. User records and the bytes hashed below stay intact.
  const legacy =
    typeof state?.format === "string" && /^([a-z]+)\.service-state\/v1$/.exec(state.format)?.[1]
  if (legacy && legacy !== "emulates" && isRecord(state.namespaces) && isRecord(state.snapshots)) {
    const upgrade = (item: unknown) => {
      if (
        !isRecord(item) ||
        typeof item.format !== "string" ||
        !item.format.startsWith(legacy + ".")
      )
        return
      const next = "emulates" + item.format.slice(legacy.length)
      if (next !== "emulates.snapshot/v1" && !nativeFields.has(next)) return
      item.format = next
      if (next === "emulates.mounts/v1" && isRecord(item.mounts))
        Object.values(item.mounts).forEach(upgrade)
    }
    Object.values(state.namespaces).forEach(upgrade)
    for (const group of Object.values(state.snapshots))
      if (isRecord(group)) Object.values(group).forEach(upgrade)
    state.format = "emulates.service-state/v1"
  }
  if (
    state?.format !== "emulates.service-state/v1" ||
    Object.keys(state).some((key) => !serviceFields.has(key)) ||
    (state.version !== undefined && typeof state.version !== "string") ||
    !isRecord(state.namespaces) ||
    !isRecord(state.snapshots) ||
    !Object.values(state.snapshots).every(isRecord) ||
    !Array.isArray(state.settings) ||
    state.settings.some(
      (setting) =>
        !isRecord(setting) ||
        !["PUT", "PATCH", "DELETE"].includes(setting.method) ||
        typeof setting.namespace !== "string" ||
        typeof setting.body !== "string" ||
        (setting.contentType !== undefined && typeof setting.contentType !== "string") ||
        typeof setting.path !== "string" ||
        !setting.path.startsWith("/") ||
        !adminPath(setting.path),
    )
  )
    throw new Error("unsupported saved state")
  state.version ??= ""
  for (const document of Object.values(state.namespaces)) checkParticipant(document)
  for (const snapshots of Object.values(state.snapshots))
    for (const document of Object.values(snapshots)) checkParticipant(document)
  return state
}

/**
 * A running clock is saved as its distance from the wall clock, so time goes on while the host is
 * asleep; a frozen one is saved as the instant it is frozen at. Saving `now` would restart a
 * running clock from the moment of the last save, further behind with every restart.
 */
const eachClock = (
  document: unknown,
  change: (clock: Record<string, unknown>) => Record<string, unknown>,
): unknown => {
  if (!isRecord(document)) return document
  const { clock, data, mounts } = document
  return {
    ...document,
    ...(isRecord(clock) && clock.frozen === false ? { clock: change(clock) } : {}),
    // Redis keeps its clock inside its encoded state.
    ...(isRecord(data) && isRecord(data.clock) && data.clock.frozen === false
      ? { data: { ...data, clock: change(data.clock) } }
      : {}),
    // Mounted runtimes hold child documents whose running clocks must detach/attach too.
    ...(document.format === "emulates.mounts/v1" && isRecord(mounts)
      ? {
          mounts: Object.fromEntries(
            Object.entries(mounts).map(([key, child]) => [key, eachClock(child, change)]),
          ),
        }
      : {}),
  }
}
export const detachClock = (document: unknown): unknown =>
  eachClock(document, ({ now, offsetMs: _offset, ...rest }) => {
    const distance = typeof now === "number" ? now - Date.now() : 0
    // It was read a moment ago. Rounded, two saves of an unchanged clock are the same.
    return { ...rest, wallOffsetMs: Math.round(distance / 50) * 50 }
  })
export const attachClock = (document: unknown): unknown =>
  eachClock(document, ({ wallOffsetMs, ...rest }) => {
    if (wallOffsetMs !== undefined && (!Number.isFinite(wallOffsetMs) || rest.now !== undefined))
      throw new Error("Invalid detached clock")
    return typeof wallOffsetMs === "number"
      ? { ...rest, now: Date.now() + wallOffsetMs, offsetMs: wallOffsetMs }
      : rest
  })

/** Roughly how fast state is captured, encoded and compressed. */
const CHARACTERS_PER_MS = 20_000
const MAX_RETRY_MS = 60_000

/** The fleet's own record: its name can never be a service's. */
export const FLEET_RECORD = ".fleet"

export type StateStore = ReturnType<typeof createStateStore>

export function createStateStore(
  options: FleetPersistence & {
    /** The service's running instance, or undefined when it is not running. */
    instance(name: string): InProcessRuntime | undefined
    version(name: string): string
    adminPrefix(name: string): string
    adminKey(name: string): string | undefined
    /** Wait for a control operation in progress; returns how to let the next one start. */
    admit(): Promise<() => void>
    captureFleet(): unknown
    restoreFleet(document: unknown): void
  },
) {
  const { storage } = options
  const delayMs = options.delayMs ?? 1000
  // Readers also accept the previous encoding when the host changes compression settings.
  const decode = (bytes: Uint8Array) =>
    bytes[0] === 0x1f ? gunzip(bytes) : new TextDecoder("utf-8", { fatal: true }).decode(bytes)
  const saved = new Set<string>()
  const dirty = new Set<string>()
  const full = new Set<string>()
  const digests = new Map<string, string>()
  const logs = new Map<string, SettingsLog>()
  const log = (name: string) => {
    let found = logs.get(name)
    if (!found) {
      found = new SettingsLog(options.adminPrefix(name))
      logs.set(name, found)
    }
    return found
  }
  /** Exporting a named snapshot is not free and it rarely changes: kept until an admin request. */
  const named = new Map<string, Record<string, Record<string, unknown>>>()
  let hydrated: Promise<void> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let scheduled: (() => void) | undefined
  let costMs = 0
  let retryMs = 0
  let saving: Promise<void> = Promise.resolve()
  /** Writes and deletes, one at a time, so a delete is never undone by a write begun before it. */
  let operations: Promise<unknown> = Promise.resolve()
  const inOrder = <T>(operation: () => Awaitable<T>): Promise<T> => {
    const work = operations.then(operation)
    operations = work.catch(() => {})
    return work
  }
  const forgotten = new Map<string, number>()
  let closed = false

  const report =
    options.onError ??
    ((error: unknown, { service, phase }: { service: string; phase: string }) =>
      console.error(`emulates fleet: ${phase} of ${service} failed`, error))

  /** Learn what is saved, and put back the fleet's own state. Every request waits for it once. */
  let unreadableFleet = false
  const hydrate = () => {
    hydrated ??= (async () => {
      for (const name of await storage.list()) saved.add(name)
      const bytes = saved.has(FLEET_RECORD) ? await storage.read(FLEET_RECORD) : undefined
      if (!bytes) return
      // Its checkpoints and clocks are worth less than the emulators that would not start.
      try {
        options.restoreFleet(JSON.parse(await decode(bytes)))
      } catch (error) {
        unreadableFleet = true
        report(error, { service: FLEET_RECORD, phase: "restore" })
      }
    })().catch((error: unknown) => {
      hydrated = undefined
      throw error
    })
    return hydrated
  }

  const captureService = (name: string, instance: InProcessRuntime): ServiceState => {
    const namespaces: ServiceState["namespaces"] = Object.create(null)
    const snapshots: ServiceState["snapshots"] = Object.create(null)
    let kept = named.get(name)
    const list = instance.snapshots.export ? instance.snapshots : undefined
    if (!kept && list) {
      kept = Object.create(null) as ServiceState["snapshots"]
      for (const namespace of instance.namespaces())
        for (const { id } of list.list(namespace)) {
          const documents = kept[namespace] ?? Object.create(null)
          documents[id] = list.export?.(id, namespace)
          kept[namespace] = documents
        }
      named.set(name, kept)
    }
    for (const namespace of new Set([...instance.namespaces(), ...log(name).controlled]))
      namespaces[namespace] = detachClock(
        instance.fleetExport(instance.fleetSnapshot(namespace, { live: true })),
      )
    Object.assign(snapshots, kept)
    return {
      format: "emulates.service-state/v1",
      version: options.version(name),
      namespaces,
      snapshots,
      settings: [...log(name).all()],
    }
  }

  const save = async (name: string): Promise<void> => {
    await hydrate()
    // Keep serving healthy services without replacing unsupported fleet metadata.
    if (name === FLEET_RECORD && unreadableFleet) return
    const release = await options.admit()
    const generation = forgotten.get(name)
    let text: string
    let state: ServiceState | undefined
    const startedAt = Date.now()
    try {
      if (name === FLEET_RECORD) text = JSON.stringify(options.captureFleet())
      else {
        const instance = options.instance(name)
        if (!instance) return
        state = captureService(name, instance)
        text = JSON.stringify(state)
      }
    } finally {
      release()
    }
    const raw = new TextEncoder().encode(text)
    const digest = await sha256(raw)
    if (digests.get(name) === digest) return
    if (state) await options.validateState?.(name, state, { phase: "save", sha256: digest })
    const bytes = options.compression === "none" ? raw : await gzip(text)
    // In a Worker the clock stands still while code runs, so the size has to tell.
    costMs = Math.max(costMs / 2, Date.now() - startedAt, text.length / CHARACTERS_PER_MS)
    if (options.maxBytes !== undefined && bytes.length > options.maxBytes) {
      full.add(name)
      throw new FleetStateTooLarge(name, bytes.length, options.maxBytes)
    }
    full.delete(name)
    await inOrder(async () => {
      if (forgotten.get(name) !== generation) return
      await storage.write(name, bytes)
      digests.set(name, digest)
      saved.add(name)
    })
  }

  /** Save everything that changed. Rejects with the first failure; what failed stays unsaved. */
  const flush = (): Promise<void> => {
    clearTimeout(timer)
    timer = undefined
    const done = scheduled
    scheduled = undefined
    const run = async () => {
      const names = [...dirty]
      dirty.clear()
      const failed: unknown[] = []
      for (const name of names)
        try {
          await save(name)
        } catch (error) {
          dirty.add(name)
          failed.push(error)
          report(error, { service: name, phase: "save" })
        }
      // A state too large stays so until something changes it; anything else may have passed.
      const retry = failed.some((error) => !(error instanceof FleetStateTooLarge))
      retryMs = retry ? Math.min(MAX_RETRY_MS, Math.max(delayMs, retryMs * 2)) : 0
      if (retry && !closed) arm(retryMs)
      if (failed.length) throw failed[0]
    }
    const work = saving.then(run)
    saving = work.catch(() => {})
    if (done) void saving.then(done)
    return work
  }

  /** Save after a while, unless a save is on its way. */
  const arm = (afterMs: number): void => {
    if (options.manual || timer !== undefined) return
    timer = setTimeout(() => void flush().catch(() => {}), afterMs)
    options.waitUntil?.(
      new Promise<void>((resolve) => {
        scheduled = resolve
      }),
    )
  }
  const touch = (name: string): void => {
    if (closed) return
    dirty.add(name)
    // About 5% of the time, whatever the size.
    arm(Math.max(delayMs, costMs * 20))
  }

  /** Put back what was saved. `false` when nothing was. */
  const restore = async (name: string, instance: InProcessRuntime): Promise<boolean> => {
    if (!saved.has(name)) return false
    const bytes = await storage.read(name)
    if (!bytes) return false
    const text = await decode(bytes)
    const state = readService(text, options.adminPrefix(name))
    if (
      !instance.snapshots.import &&
      Object.values(state.snapshots).some((entries) => Object.keys(entries).length)
    )
      throw new Error("Unsupported named snapshots")
    const digest = await sha256(
      bytes[0] !== 0x1f && bytes.buffer instanceof ArrayBuffer
        ? new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
        : new TextEncoder().encode(text),
    )
    await options.validateState?.(name, state, { phase: "restore", sha256: digest })
    const adminKey = options.adminKey(name)
    // Settings first: a snapshot restored after them wins where the two overlap. One that names a
    // record is refused here, before the records are back; the snapshot holds its effect.
    for (const setting of state.settings) {
      const response = await instance.fetch(
        new Request(`http://fleet.internal${setting.path}`, {
          method: setting.method,
          headers: {
            "x-emulates-namespace": setting.namespace,
            ...(setting.contentType ? { "content-type": setting.contentType } : {}),
            ...(adminKey ? { "x-emulates-admin-key": adminKey } : {}),
          },
          body: setting.body,
        }),
      )
      await response.body?.cancel()
    }
    for (const [namespace, document] of Object.entries(state.namespaces))
      instance.fleetRestore(instance.fleetImport(namespace, attachClock(document)), namespace)
    for (const [namespace, documents] of Object.entries(state.snapshots))
      for (const [id, document] of Object.entries(documents))
        instance.snapshots.import?.(document as never, { name: id, namespace })
    logs.set(name, new SettingsLog(options.adminPrefix(name), state.settings))
    // Saving what was just read would write the same again.
    digests.set(name, digest)
    return true
  }

  return {
    hydrate,
    flush,
    touch,
    restore,
    report,
    /** A request may have changed more than records: what it did, if it succeeded. */
    changed(name: string, change: AdminChange): void {
      named.delete(name)
      log(name).apply(change)
    },
    has: (name: string) => saved.has(name),
    full: (name: string) => full.has(name),
    limit: options.maxBytes,
    /** Delete a service's saved state. */
    async forget(name: string): Promise<void> {
      dirty.delete(name)
      full.delete(name)
      digests.delete(name)
      logs.delete(name)
      named.delete(name)
      forgotten.set(name, (forgotten.get(name) ?? 0) + 1)
      await inOrder(async () => {
        saved.delete(name)
        digests.delete(name)
        await storage.delete(name)
      })
    },
    /** Stop saving. Anything unsaved is lost; `flush` first to keep it. */
    async close(): Promise<void> {
      closed = true
      clearTimeout(timer)
      dirty.clear()
      scheduled?.()
      await saving
    },
  }
}

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> =>
  [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")

const gzip = async (text: string): Promise<Uint8Array> =>
  new Uint8Array(
    await new Response(
      new Blob([text]).stream().pipeThrough(new CompressionStream("gzip")),
    ).arrayBuffer(),
  )

const gunzip = async (bytes: Uint8Array): Promise<string> =>
  new TextDecoder("utf-8", { fatal: true }).decode(
    await new Response(
      new Blob([bytes as Uint8Array<ArrayBuffer>])
        .stream()
        .pipeThrough(new DecompressionStream("gzip")),
    ).arrayBuffer(),
  )
