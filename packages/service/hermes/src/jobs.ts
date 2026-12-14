import { Collection, IdSequence } from "@crvouga/mockingbird-service"
import type { SqliteClient } from "@crvouga/mockingbird-sqlite"
import { invalid } from "./fixtures.js"
import { HermesError, record, unsupported } from "./runs.js"

type Outcome = { status: "ok" | "error"; error?: string; delivery_error?: string }
type Job = {
  id: string
  name: string
  prompt: string
  schedule: string
  deliver: string
  enabled: boolean
  state: "paused" | "scheduled"
  paused_reason: string | null
  next_run_at: string | null
  last_run_at: string | null
  last_status: Outcome["status"] | null
  failure_streak: number
  last_error: string | null
  last_delivery_error: string | null
}
type StoredJob = { job: Job; scope: string; outcomes: Outcome[] }
function next(schedule: string, now: number) {
  const match = /^every (\d+)([smhd])$/.exec(schedule)
  const cron = /^(?:\*|\*\/(\d+)) \* \* \* \*$/.exec(schedule)
  if (!match && !cron)
    return unsupported("job schedule must be every Ns/m/h/d or a minute cron interval")
  const interval = match
    ? Number(match[1]) * ({ s: 1000, m: 60000, h: 3600000, d: 86400000 }[match[2] ?? ""] ?? 0)
    : Number(cron?.[1] ?? 1) * 60000
  if (
    !Number.isSafeInteger(interval) ||
    interval <= 0 ||
    now + interval > 8.64e15 ||
    (cron && 3600000 % interval !== 0)
  )
    return invalid()
  return new Date(
    cron ? Math.floor(now / interval) * interval + interval : now + interval,
  ).toISOString()
}
function changes(value: unknown) {
  if (!record(value) || !Object.keys(value).length) return invalid()
  for (const [key, v] of Object.entries(value)) {
    if (!["name", "prompt", "schedule", "deliver", "paused", "paused_reason"].includes(key))
      return unsupported("job option")
    if (key === "paused" ? typeof v !== "boolean" : typeof v !== "string") return invalid()
    if (["name", "schedule"].includes(key) && !String(v).trim()) return invalid()
  }
  return value as Partial<
    Pick<Job, "name" | "prompt" | "schedule" | "deliver" | "paused_reason">
  > & { paused?: boolean }
}
export class JobFixtures {
  private readonly jobs: Collection<StoredJob>
  private readonly ids: IdSequence
  constructor(
    sqlite: SqliteClient,
    namespace: string,
    private readonly now: () => number,
  ) {
    this.jobs = new Collection(sqlite, namespace, "hermes-jobs")
    this.ids = new IdSequence(sqlite, namespace, "hermes-job-ids")
  }
  private fire(row: StoredJob, at: number) {
    const { job } = row
    const outcome = row.outcomes.shift() ?? { status: "ok" }
    job.last_run_at = new Date(at).toISOString()
    job.last_status = outcome.status
    job.failure_streak = outcome.status === "ok" ? 0 : job.failure_streak + 1
    job.last_error = outcome.status === "error" ? (outcome.error ?? "Execution failed") : null
    job.last_delivery_error = outcome.delivery_error ?? null
  }
  tick() {
    const now = this.now()
    for (const { id, value } of this.jobs.list()) {
      const { job } = value
      if (!job.enabled || !job.next_run_at || Date.parse(job.next_run_at) > now) continue
      this.fire(value, Date.parse(job.next_run_at))
      job.next_run_at = next(job.schedule, now)
      this.jobs.update(id, value)
    }
  }
  private get(id: string, scope?: string) {
    const row = this.jobs.get(id)
    if (!row || (scope !== undefined && scope !== row.scope))
      throw new HermesError(404, "Job not found", "job_not_found")
    return row
  }
  enqueue(id: string, body: unknown) {
    if (
      !record(body) ||
      !["ok", "error"].includes(String(body.status)) ||
      ("error" in body && typeof body.error !== "string") ||
      ("delivery_error" in body && typeof body.delivery_error !== "string")
    )
      return invalid()
    const row = this.get(id)
    row.outcomes.push(body as Outcome)
    this.jobs.update(id, row)
    return { queued: row.outcomes.length }
  }
  list(scope: string, includeDisabled: boolean) {
    this.tick()
    return {
      jobs: this.jobs
        .list({ where: (row) => row.scope === scope && (includeDisabled || row.job.enabled) })
        .map((row) => row.value.job),
    }
  }
  create(scope: string, body: unknown) {
    const {
      name,
      schedule,
      paused,
      prompt = "",
      deliver = "local",
      paused_reason = null,
    } = changes(body)
    if (!name || !schedule) return invalid()
    const due = next(schedule, this.now())
    const job: Job = {
      id: this.ids.next("", 12),
      name,
      schedule,
      deliver,
      prompt,
      enabled: !paused,
      state: paused ? "paused" : "scheduled",
      paused_reason,
      next_run_at: paused ? null : due,
      last_run_at: null,
      last_status: null,
      failure_streak: 0,
      last_error: null,
      last_delivery_error: null,
    }
    this.jobs.insert(job.id, { job, scope, outcomes: [] })
    return { job }
  }
  operate(scope: string, id: string, op: string, body: unknown) {
    this.tick()
    const row = this.get(id, scope)
    const { job } = row
    if (op === "JobGet") return { job }
    if (op === "JobDelete") {
      this.jobs.delete(id)
      return { ok: true }
    }
    if (op === "JobRun") this.fire(row, this.now())
    else {
      const { paused, ...fields } =
        op === "JobUpdate" ? changes(body) : { paused: op === "JobPause" }
      Object.assign(job, fields)
      if (paused !== undefined) {
        job.enabled = !paused
        job.state = paused ? "paused" : "scheduled"
        if (!paused) job.paused_reason = null
      }
      if (paused !== undefined || "schedule" in fields) {
        const due = next(job.schedule, this.now())
        job.next_run_at = job.enabled ? due : null
      }
    }
    this.jobs.update(id, row)
    return { job }
  }
}
