import { Collection } from "@crvouga/mockingbird-service"
import type { SqliteClient } from "@crvouga/mockingbird-sqlite"
import { invalid } from "./fixtures.js"
import { HermesError, type RunRecord, record, terminal } from "./runs.js"

export type Prompt = {
  kind: "approval" | "clarify"
  prompt_id: string
  execution_generation: number
  choices: string[]
  timeout_s?: number
  multi_select?: boolean
}
type ControlState = { expires: Record<string, number>; steer?: string }
function prompt(value: unknown, generation: number): Prompt {
  if (
    !record(value) ||
    typeof value.prompt_id !== "string" ||
    !value.prompt_id ||
    !Array.isArray(value.choices) ||
    !value.choices.every((c) => typeof c === "string") ||
    (value.kind === "approval"
      ? typeof value.description !== "string"
      : value.kind !== "clarify" ||
        typeof value.question !== "string" ||
        typeof value.multi_select !== "boolean") ||
    ("timeout_s" in value &&
      (typeof value.timeout_s !== "number" ||
        !Number.isFinite(value.timeout_s) ||
        value.timeout_s <= 0)) ||
    ("execution_generation" in value && value.execution_generation !== generation)
  )
    return invalid()
  return { ...value, execution_generation: generation } as Prompt
}
const stale = () => new HermesError(409, "Stale execution generation", "stale_generation")
const missing = () => new HermesError(409, "Run has no pending control", "approval_not_pending")
function validateKeys(body: unknown, keys: string[]): asserts body is Record<string, unknown> {
  if (
    !record(body) ||
    Object.keys(body).length !== keys.length ||
    keys.some((k) => !Object.hasOwn(body, k))
  )
    invalid()
}
export class RunControls {
  private readonly storage: Collection<ControlState>
  constructor(
    sqlite: SqliteClient,
    namespace: string,
    private readonly now: () => number,
  ) {
    this.storage = new Collection(sqlite, namespace, "hermes-controls")
  }
  observe(run: RunRecord, body: Record<string, unknown>) {
    const state = this.storage.get(run.run_id) ?? { expires: {} }
    const generation = body.execution_generation ?? run.execution_generation
    if ("execution_generation" in body || "pending_controls" in body) {
      if (
        !run.execution_generation ||
        typeof generation !== "number" ||
        !Number.isSafeInteger(generation) ||
        generation < run.execution_generation
      )
        return invalid()
      if (!["running", "waiting_for_approval"].includes(run.status)) return invalid()
      const values = body.pending_controls ?? []
      if (!Array.isArray(values)) return invalid()
      const prompts = values.map((value) => prompt(value, generation))
      if (new Set(prompts.map((p) => p.prompt_id)).size !== prompts.length) return invalid()
      run.execution_generation = generation
      run.pending_controls = prompts
      state.expires = Object.fromEntries(
        prompts
          .filter((p) => p.timeout_s)
          .map((p) => [p.prompt_id, this.now() + Number(p.timeout_s) * 1000]),
      )
      run.status = prompts.some((p) => p.kind === "approval") ? "waiting_for_approval" : "running"
    }
    if (body.last_event === "tool.started") delete state.steer
    if (terminal(run.status) || run.status === "stopping" || run.status === "unknown") {
      if (run.pending_controls) run.pending_controls = []
      state.expires = {}
      if (terminal(run.status)) {
        if (state.steer) run.pending_steer = state.steer
        this.storage.delete(run.run_id)
        return
      }
    }
    if (state.steer || Object.keys(state.expires).length) this.storage.insert(run.run_id, state)
    else this.storage.delete(run.run_id)
  }
  expire(run: RunRecord) {
    const pending = run.pending_controls
    if (!pending?.length) return false
    const state = this.storage.get(run.run_id)
    if (!state) return false
    const live = pending.filter(
      (p) =>
        !(
          Object.hasOwn(state.expires, p.prompt_id) &&
          Number(state.expires[p.prompt_id]) <= this.now()
        ),
    )
    if (live.length === pending.length) return false
    run.pending_controls = live
    run.status = live.some((p) => p.kind === "approval") ? "waiting_for_approval" : "running"
    run.last_event = "control.expired"
    return true
  }
  answer(run: RunRecord, kind: "approval" | "clarify", body: unknown) {
    const field = kind === "approval" ? "choice" : "answer"
    const keys = ["request_id", field]
    if (run.execution_generation) keys.push("execution_generation")
    validateKeys(body, keys)
    const response = body[field]
    if (run.execution_generation) {
      if (run.execution_generation !== body.execution_generation) throw stale()
      const pending = run.pending_controls ?? []
      const target = pending.find((p) => p.kind === kind && p.prompt_id === body.request_id)
      if (!target) throw missing()
      const answers = target.multi_select && Array.isArray(response) ? response : [response]
      if (
        !answers.length ||
        answers.some(
          (x) =>
            typeof x !== "string" ||
            !x.trim() ||
            (target.choices.length && !target.choices.includes(x)),
        )
      )
        return invalid()
      run.pending_controls = pending.filter((p) => p !== target)
    } else {
      if (
        run.status !== "waiting_for_approval" ||
        !run.approval ||
        body.request_id !== run.approval.request_id
      )
        throw missing()
      if (typeof response !== "string" || !["once", "session", "always", "deny"].includes(response))
        return invalid()
      delete run.approval
    }
    run.status = run.pending_controls?.some((p) => p.kind === "approval")
      ? "waiting_for_approval"
      : "running"
    run.last_event = `${kind}.responded`
    return {
      object: `hermes.run.${kind}_response`,
      run_id: run.run_id,
      request_id: body.request_id,
      resolved: 1,
      ...(kind === "approval" ? { choice: response } : {}),
    }
  }
  steer(run: RunRecord, body: unknown) {
    if (run.status !== "running")
      throw new HermesError(
        409,
        `Run is not currently accepting steer input: ${run.run_id}`,
        "run_not_accepting_steer",
      )
    validateKeys(body, ["input"])
    if (typeof body.input !== "string" || !body.input.trim()) return invalid()
    const state = this.storage.get(run.run_id) ?? { expires: {} }
    state.steer = [state.steer, body.input.trim()].filter(Boolean).join("\n")
    this.storage.insert(run.run_id, state)
    run.last_event = "run.steered"
    return { object: "hermes.run.steer", run_id: run.run_id, accepted: true }
  }
  resolve(run: RunRecord, body: unknown) {
    validateKeys(body, ["admission_id", "execution_generation"])
    if (body.admission_id !== run.admission_id)
      throw new HermesError(409, "Admission not found", "not_found")
    if (run.execution_generation !== body.execution_generation || run.status !== "unknown")
      throw stale()
    run.status = "cancelled"
    run.last_event = "run.cancelled"
    this.observe(run, {})
    return run
  }
}
