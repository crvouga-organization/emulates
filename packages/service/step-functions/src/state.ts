import { Collection, IdSequence } from "@crvouga/emulates-service"
import type { SqliteClient } from "@crvouga/emulates-sqlite"

export type ExecutionStatus = "RUNNING" | "SUCCEEDED" | "FAILED" | "TIMED_OUT" | "ABORTED"
export type StateMachine = {
  arn: string
  name: string
  /** Amazon States Language JSON. Interpreted unless `scripted` or `taskToken` is set. */
  definition?: string
  roleArn?: string
  type?: "STANDARD" | "EXPRESS"
  creationDate?: number
  scripted?: {
    status: Exclude<ExecutionStatus, "RUNNING">
    output?: string
    error?: string
    cause?: string
    afterMs?: number
  }
  taskToken?: boolean
}
export type Execution = {
  arn: string
  stateMachineArn: string
  name: string
  input: string
  traceHeader?: string
  status: ExecutionStatus
  startDate: number
  stopDate?: number
  output?: string
  error?: string
  cause?: string
  taskToken?: string
  /** Wait/Retry/scripted completion instant on the shared clock. */
  dueAt?: number
  /** Interpreter position for ASL-driven executions. */
  cursor?: ExecutionCursor
}
export type ExecutionCursor = {
  state: string
  /** The current state's raw input, as JSON text. */
  input: string
  phase: "enter" | "wait" | "retry"
  enteredAt: number
  enteredEventId: number
  /** Attempts used per retrier index. */
  attempts: number[]
  retryCount: number
}
export type HistoryEvent = {
  id: number
  executionArn: string
  timestamp: number
  type: string
  previousEventId: number
  details?: Record<string, unknown>
}
export class StepFunctionsState {
  readonly machines: Collection<StateMachine>
  readonly executions: Collection<Execution>
  readonly history: Collection<HistoryEvent>
  readonly ids: IdSequence
  constructor(sqlite: SqliteClient, namespace: string) {
    this.machines = new Collection(sqlite, namespace, "sfn_machines")
    this.executions = new Collection(sqlite, namespace, "sfn_executions")
    this.history = new Collection(sqlite, namespace, "sfn_history")
    this.ids = new IdSequence(sqlite, namespace, "sfn")
  }
}
