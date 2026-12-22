import { Collection, IdSequence } from "@crvouga/emulates-service"
import type { SqliteClient } from "@crvouga/emulates-sqlite"
import {
  type FlagOverride,
  type FlagOverrideTarget,
  type FlagRecord,
  type FlagSpec,
  overrideTargetMatches,
  sameOverrideTarget,
} from "./flags.js"

/**
 * One captured event, reduced to what a test asserts on. `$exception` events keep only their
 * name and ids, and free-text properties (messages, bodies, stacks) are dropped from every
 * event before it is stored.
 */
export type CapturedEvent = {
  uuid: string
  event: string
  distinct_id: string
  properties: Record<string, unknown>
  /** The client's timestamp, or the mock clock's when it sent none. */
  timestamp: string
  /** Mock-clock epoch ms the mock received it. */
  receivedAtMs: number
  /** `/batch/`, `/e/`, `/i/v0/e/`. */
  endpoint: string
}

/** A canned HogQL answer: the first whose `match` occurs in the query wins. */
export type QueryResult = {
  match?: string
  columns?: string[]
  results: unknown[][]
}

/** Per-namespace knobs, set through `PUT /__admin/settings`; cleared on reset. */
export type Settings = {
  /** Remote config `sessionRecording`: `false` (default) or `{endpoint: "/s/"}`. */
  sessionRecording: boolean
  /** Include release-condition evaluation reasons in detailed responses. */
  flagEvaluationReasons: boolean
  /** Canned `POST /api/projects/{id}/query/` answers. */
  queryResults: QueryResult[]
  /** Times `POST /__admin/flags/bump` was called (a marker; nothing else changes). */
  generation: number
  /** Session-recording posts to `/s/`. */
  recordings: number
}

export const DEFAULT_SETTINGS: Settings = {
  sessionRecording: false,
  flagEvaluationReasons: false,
  queryResults: [],
  generation: 0,
  recordings: 0,
}

/** One `$snapshot` batch posted to `/s/` while session recording is enabled. */
export type RecordingSnapshotBatch = {
  uuid?: string
  distinct_id: string
  window_id: string | null
  timestamp: string
  receivedAtMs: number
  snapshot_data: unknown[]
  snapshot_source?: string
}

/** Stored session recording aggregated by `$session_id`. */
export type RecordingSession = {
  session_id: string
  distinct_id: string
  window_ids: string[]
  snapshot_count: number
  batch_count: number
  first_received_at_ms: number
  last_received_at_ms: number
  snapshots: unknown[]
  batches: RecordingSnapshotBatch[]
}

export type RecordingSummary = Omit<RecordingSession, "snapshots" | "batches">

export type ExperimentRecord = {
  id: number
  projectId: string
  name: string
  feature_flag_key: string
  parameters: Record<string, unknown>
  metrics: unknown[]
  start_date: string | null
  end_date: string | null
  archived: boolean
  created_at: string
  updated_at: string
}

export class PostHogState {
  readonly flags: Collection<FlagRecord>
  readonly experiments: Collection<ExperimentRecord>
  readonly events: Collection<CapturedEvent>
  readonly recordings: Collection<RecordingSession>
  readonly settings: Collection<Settings>
  readonly ids: IdSequence

  constructor(
    private readonly sqlite: SqliteClient,
    namespace: string,
    private readonly seed: { flags: Record<string, FlagSpec>; settings: Partial<Settings> },
    private readonly now: () => number,
    private readonly projectId?: string,
  ) {
    this.flags = new Collection(sqlite, namespace, projectId ? `flags-${projectId}` : "flags")
    this.experiments = new Collection(sqlite, namespace, "experiments")
    this.events = new Collection(sqlite, namespace, "events")
    this.recordings = new Collection(sqlite, namespace, "recordings")
    this.settings = new Collection(sqlite, namespace, "settings")
    this.ids = new IdSequence(sqlite, namespace, "posthog")
    this.ensureSeeded()
  }

  /** Re-apply the seed flags and settings after a reset. */
  ensureSeeded(): void {
    if (!this.settings.has("settings")) {
      this.settings.insert("settings", { ...DEFAULT_SETTINGS, ...this.seed.settings })
      for (const [key, spec] of Object.entries(this.seed.flags)) this.putFlag(key, spec)
    }
  }

  current(): Settings {
    return { ...DEFAULT_SETTINGS, ...this.settings.get("settings") }
  }

  update(patch: Partial<Settings>): Settings {
    const next = { ...this.current(), ...patch }
    this.settings.insert("settings", next)
    return next
  }

  /** Flags in creation order (PostHog lists by id). */
  listFlags(): FlagRecord[] {
    return this.flags
      .list({ order: "oldest" })
      .map((row) => row.value)
      .sort((a, b) => a.id - b.id)
  }

  findFlag(idOrKey: string): FlagRecord | undefined {
    return (
      this.flags.get(idOrKey) ??
      this.listFlags().find((flag) => String(flag.id) === idOrKey && !flag.deleted)
    )
  }

  private nextFlagId(): number {
    if (this.projectId) {
      const counter = new Collection<number>(this.sqlite, this.flags.namespace, "project-flag-ids")
      const id = (counter.get("last") ?? 0) + 1
      counter.insert("last", id)
      return id
    }
    return this.listFlags().reduce((max, flag) => Math.max(max, flag.id), 0) + 1
  }

  /** Create or replace a flag (keeping its id, bumping its version). */
  putFlag(key: string, spec: FlagSpec): FlagRecord {
    const existing = this.flags.get(key)
    const iso = new Date(this.now()).toISOString()
    const record: FlagRecord = {
      id: existing?.id ?? this.nextFlagId(),
      key,
      name: spec.name ?? existing?.name ?? "",
      active: spec.active ?? true,
      deleted: false,
      // Defaults mirror the admin route so a partial spec can never reach evaluation (#969).
      default: spec.default ?? null,
      payload: spec.payload ?? null,
      overrides: spec.overrides ?? [],
      ...(spec.filters ? { filters: spec.filters } : {}),
      ...(spec.rolloutPercentage != null ? { rolloutPercentage: spec.rolloutPercentage } : {}),
      version: (existing?.version ?? 0) + 1,
      created_at: existing?.created_at ?? iso,
      updated_at: iso,
    }
    this.flags.insert(key, record)
    return record
  }

  importFlags(specs: Record<string, FlagSpec>, replace: boolean): number {
    return this.sqlite.transaction(() => {
      const existing = this.listFlags()
      const replaced = existing.filter((flag) => replace || Object.hasOwn(specs, flag.key)).length
      if (replace) {
        for (const flag of existing) {
          if (!Object.hasOwn(specs, flag.key)) this.flags.delete(flag.key)
        }
      }
      for (const [key, spec] of Object.entries(specs)) this.putFlag(key, spec)
      return replaced
    })
  }

  patchFlag(
    key: string,
    patch: Partial<FlagRecord>,
    options: { clearFilters?: boolean } = {},
  ): FlagRecord | undefined {
    return this.sqlite.transaction(() => {
      const existing = this.flags.get(key)
      if (!existing) return undefined
      const record: FlagRecord = {
        ...existing,
        ...patch,
        version: existing.version + 1,
        updated_at: new Date(this.now()).toISOString(),
      }
      if (options.clearFilters) delete record.filters
      this.flags.insert(key, record)
      return record
    })
  }

  /** Atomically add or replace one override without clobbering `default` or other overrides. */
  upsertFlagOverride(key: string, override: FlagOverride): FlagRecord {
    return this.sqlite.transaction(() => {
      const existing = this.flags.get(key)
      if (!existing) {
        return this.putFlag(key, { default: null, overrides: [override] })
      }
      const overrides = existing.overrides.slice()
      const index = overrides.findIndex((each) => sameOverrideTarget(each, override))
      if (index === -1) overrides.push(override)
      else overrides[index] = override
      const record: FlagRecord = {
        ...existing,
        overrides,
        version: existing.version + 1,
        updated_at: new Date(this.now()).toISOString(),
      }
      this.flags.insert(key, record)
      return record
    })
  }

  /** Atomically remove matching override(s) without changing `default` or other overrides. */
  removeFlagOverride(key: string, target: FlagOverrideTarget): FlagRecord | undefined {
    return this.sqlite.transaction(() => {
      const existing = this.flags.get(key)
      if (!existing) return undefined
      const overrides = existing.overrides.filter((each) => !overrideTargetMatches(each, target))
      const record: FlagRecord = {
        ...existing,
        overrides,
        version: existing.version + 1,
        updated_at: new Date(this.now()).toISOString(),
      }
      this.flags.insert(key, record)
      return record
    })
  }

  /** Append one decoded `$snapshot` batch to a recording session. */
  appendRecordingBatch(sessionId: string, batch: RecordingSnapshotBatch): RecordingSession {
    return this.sqlite.transaction(() => {
      const existing = this.recordings.get(sessionId)
      const windowIds = existing ? existing.window_ids.slice() : []
      if (batch.window_id && !windowIds.includes(batch.window_id)) windowIds.push(batch.window_id)
      const snapshots = existing
        ? [...existing.snapshots, ...batch.snapshot_data]
        : [...batch.snapshot_data]
      const batches = existing ? [...existing.batches, batch] : [batch]
      const record: RecordingSession = {
        session_id: sessionId,
        distinct_id: batch.distinct_id || existing?.distinct_id || "",
        window_ids: windowIds,
        snapshot_count: snapshots.length,
        batch_count: batches.length,
        first_received_at_ms: existing?.first_received_at_ms ?? batch.receivedAtMs,
        last_received_at_ms: batch.receivedAtMs,
        snapshots,
        batches,
      }
      this.recordings.insert(sessionId, record)
      return record
    })
  }

  listRecordings(query: { session_id?: string; distinct_id?: string } = {}): RecordingSummary[] {
    return this.recordings
      .list({
        order: "oldest",
        where: (session) =>
          (query.session_id === undefined || session.session_id === query.session_id) &&
          (query.distinct_id === undefined || session.distinct_id === query.distinct_id),
      })
      .map(({ value }) => ({
        session_id: value.session_id,
        distinct_id: value.distinct_id,
        window_ids: value.window_ids,
        snapshot_count: value.snapshot_count,
        batch_count: value.batch_count,
        first_received_at_ms: value.first_received_at_ms,
        last_received_at_ms: value.last_received_at_ms,
      }))
  }

  getRecording(sessionId: string): RecordingSession | undefined {
    return this.recordings.get(sessionId)
  }

  nextEventId(): string {
    return this.ids.next("evt_", 20)
  }
}
