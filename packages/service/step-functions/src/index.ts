import { type APIOptions, bootSqlite, sigV4AccessKeyId } from "@crvouga/emulates-service"
import { clearNamespace } from "@crvouga/emulates-sqlite"
import { DefinitionError, parseDefinition } from "./asl.js"
import { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
import { Interpreter, type TaskDispatchers } from "./interpreter.js"
import {
  type Execution,
  type ExecutionStatus,
  type StateMachine,
  StepFunctionsState,
} from "./state.js"

export {
  type Definition,
  DefinitionError,
  parseDefinition,
  StatesError,
  SUPPORTED_INTRINSICS,
  TaskFailure,
} from "./asl.js"
export { type HttpDispatchOptions, httpLambdaInvoker, httpSqsSender } from "./http-dispatch.js"
export type {
  InvokeLambda,
  SendSqsMessage,
  TaskDispatchers,
  TaskHandler,
  TaskHandlerInput,
} from "./interpreter.js"
export type { StepFunctionsRuntime, StepFunctionsRuntimeOptions } from "./runtime.js"
export { createRuntime, STEP_FUNCTIONS_PRESETS } from "./runtime.js"
export type {
  Execution,
  ExecutionCursor,
  ExecutionStatus,
  HistoryEvent,
  StateMachine,
} from "./state.js"
export { document, operationIds, supportedOperationIds }
export const STEP_FUNCTIONS_NAMESPACE = "step-functions"
export const accessKeyCredential = sigV4AccessKeyId
export type StateMachineSeed = Omit<StateMachine, "arn"> & { arn?: string }
export type StepFunctionsAPIOptions = APIOptions &
  TaskDispatchers & {
    region?: string
    accountId?: string
    stateMachines?: readonly StateMachineSeed[]
  }
const NAME = /^[A-Za-z0-9_-]{1,80}$/
type Input = Record<string, unknown>

export class StepFunctionsAPI {
  readonly state: StepFunctionsState
  private readonly sqlite
  private readonly namespace: string
  private readonly now: () => number
  private readonly region: string
  private readonly accountId: string
  private readonly interpreter: Interpreter
  constructor(private readonly options: StepFunctionsAPIOptions = {}) {
    this.sqlite = bootSqlite(options.sqlite)
    this.namespace = options.namespace ?? STEP_FUNCTIONS_NAMESPACE
    this.now = options.now ?? Date.now
    this.region = options.region ?? "us-east-1"
    this.accountId = options.accountId ?? "000000000000"
    this.state = new StepFunctionsState(this.sqlite, this.namespace)
    this.interpreter = new Interpreter({
      now: () => this.now(),
      region: this.region,
      dispatchers: {
        ...(options.invokeLambda ? { invokeLambda: options.invokeLambda } : {}),
        ...(options.sendSqsMessage ? { sendSqsMessage: options.sendSqsMessage } : {}),
        ...(options.taskHandlers ? { taskHandlers: options.taskHandlers } : {}),
      },
      machine: (arn) => this.state.machines.get(arn),
      execution: (arn) => this.state.executions.get(arn),
      save: (execution) => {
        this.state.executions.insert(execution.arn, execution)
      },
      event: (execution, type, details) => this.event(execution, type, details),
      finish: (arn, status, values) => {
        this.transition(arn, status, values)
      },
      id: (prefix, length) => this.state.ids.next(prefix, length),
    })
    this.seed()
  }
  private seed() {
    for (const machine of this.options.stateMachines ?? []) this.register(machine)
  }
  async reset() {
    clearNamespace(this.sqlite, this.namespace)
    this.seed()
  }
  /**
   * Register (or replace) a state machine. A `definition` is validated like CreateStateMachine
   * and throws {@link DefinitionError} when it is not valid ASL.
   */
  register(input: StateMachineSeed) {
    if (input.definition !== undefined) parseDefinition(input.definition)
    const machine: StateMachine = {
      creationDate: this.now(),
      ...input,
      arn:
        input.arn ?? `arn:aws:states:${this.region}:${this.accountId}:stateMachine:${input.name}`,
    }
    this.state.machines.insert(machine.arn, machine)
    return machine
  }
  private response(body: unknown, status = 200) {
    const id = this.state.ids.next("req-", 20)
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/x-amz-json-1.0", "x-amzn-requestid": id },
    })
  }
  private error(type: string, message: string) {
    return this.response({ __type: type, message }, 400)
  }
  private execution(arn: unknown) {
    return typeof arn === "string" ? this.state.executions.get(arn) : undefined
  }
  private events(arn: string) {
    return this.state.history
      .list({ where: (event) => event.executionArn === arn, order: "oldest" })
      .map(({ value }) => value)
  }
  private event(execution: Execution, type: string, details?: Record<string, unknown>) {
    const existing = this.events(execution.arn)
    const event = {
      id: existing.length + 1,
      executionArn: execution.arn,
      timestamp: this.now(),
      type,
      previousEventId: existing.at(-1)?.id ?? 0,
      ...(details ? { details } : {}),
    }
    this.state.history.insert(`${execution.arn}:${event.id}`, event)
    return event
  }
  private json(value: unknown, type: "input" | "output") {
    if (typeof value !== "string") throw new SyntaxError(`${type} must be a JSON string`)
    try {
      JSON.parse(value)
    } catch {
      throw new SyntaxError(`InvalidExecution${type === "input" ? "Input" : "Output"}`)
    }
    return value
  }
  private interpreted(machine: StateMachine) {
    return machine.definition !== undefined && !machine.scripted && !machine.taskToken
  }
  /** Bring an execution up to the clock: scripted completion, or resume a parked ASL run. */
  private async advance(execution: Execution) {
    const current = this.refresh(execution)
    if (current.status !== "RUNNING" || !current.cursor || this.interpreter.isActive(current.arn))
      return current
    await this.interpreter.drive(current.arn)
    return this.state.executions.get(current.arn) ?? current
  }
  private refresh(execution: Execution) {
    if (
      execution.status === "RUNNING" &&
      execution.dueAt !== undefined &&
      execution.dueAt <= this.now()
    ) {
      const machine = this.state.machines.get(execution.stateMachineArn)
      const scripted = machine?.scripted
      if (scripted)
        return (
          this.transition(execution.arn, scripted.status, {
            ...(scripted.output !== undefined ? { output: scripted.output } : {}),
            ...(scripted.error !== undefined ? { error: scripted.error } : {}),
            ...(scripted.cause !== undefined ? { cause: scripted.cause } : {}),
          }) ?? execution
        )
    }
    return execution
  }
  transition(
    arn: string,
    status: Exclude<ExecutionStatus, "RUNNING">,
    values: { output?: string; error?: string; cause?: string } = {},
  ) {
    const current = this.state.executions.get(arn)
    if (current?.status !== "RUNNING") return undefined
    if (values.output !== undefined) this.json(values.output, "output")
    const next: Execution = {
      ...current,
      status,
      stopDate: this.now(),
      ...(values.output !== undefined ? { output: values.output } : {}),
      ...(values.error !== undefined ? { error: values.error } : {}),
      ...(values.cause !== undefined ? { cause: values.cause } : {}),
    }
    this.state.executions.insert(arn, next)
    const suffix =
      status === "SUCCEEDED"
        ? "Succeeded"
        : status === "FAILED"
          ? "Failed"
          : status === "TIMED_OUT"
            ? "TimedOut"
            : "Aborted"
    this.event(
      next,
      `Execution${suffix}`,
      status === "SUCCEEDED"
        ? {
            ...(next.output !== undefined
              ? { output: next.output, outputDetails: { truncated: false } }
              : {}),
          }
        : {
            ...(next.error !== undefined ? { error: next.error } : {}),
            ...(next.cause !== undefined ? { cause: next.cause } : {}),
          },
    )
    return next
  }
  private publicExecution(current: Execution) {
    return {
      executionArn: current.arn,
      stateMachineArn: current.stateMachineArn,
      name: current.name,
      status: current.status,
      startDate: current.startDate / 1000,
      ...(current.stopDate !== undefined ? { stopDate: current.stopDate / 1000 } : {}),
      input: current.input,
      ...(current.output !== undefined ? { output: current.output } : {}),
      ...(current.error !== undefined ? { error: current.error } : {}),
      ...(current.cause !== undefined ? { cause: current.cause } : {}),
      ...(current.traceHeader ? { traceHeader: current.traceHeader } : {}),
    }
  }
  private callback(token: unknown) {
    return typeof token === "string"
      ? this.state.executions
          .list({
            where: (execution) => execution.status === "RUNNING" && execution.taskToken === token,
          })
          .map(({ value }) => value)[0]
      : undefined
  }
  private describeMachine(machine: StateMachine) {
    return {
      stateMachineArn: machine.arn,
      name: machine.name,
      status: "ACTIVE",
      definition: machine.definition ?? "",
      roleArn: machine.roleArn ?? "",
      type: machine.type ?? "STANDARD",
      creationDate: (machine.creationDate ?? 0) / 1000,
    }
  }
  /** CreateStateMachine, DescribeStateMachine, ListStateMachines, DeleteStateMachine. */
  private machineOperation(operation: string, input: Input): Response | undefined {
    if (operation === "CreateStateMachine") {
      const name = input.name
      if (typeof name !== "string" || !NAME.test(name))
        return this.error("InvalidName", `Invalid Name: '${String(name)}'`)
      if (typeof input.definition !== "string")
        return this.error(
          "ValidationException",
          "1 validation error detected: Value null at 'definition' failed to satisfy constraint: Member must not be null",
        )
      if (typeof input.roleArn !== "string")
        return this.error(
          "ValidationException",
          "1 validation error detected: Value null at 'roleArn' failed to satisfy constraint: Member must not be null",
        )
      if (!input.roleArn.startsWith("arn:"))
        return this.error(
          "InvalidArn",
          `Invalid Arn: 'Resource type not valid in this context: ${input.roleArn}'`,
        )
      const type = input.type === "EXPRESS" ? "EXPRESS" : "STANDARD"
      parseDefinition(input.definition)
      const arn = `arn:aws:states:${this.region}:${this.accountId}:stateMachine:${name}`
      const existing = this.state.machines.get(arn)
      if (existing) {
        if (
          existing.definition === input.definition &&
          existing.roleArn === input.roleArn &&
          (existing.type ?? "STANDARD") === type
        )
          return this.response({
            stateMachineArn: arn,
            creationDate: (existing.creationDate ?? 0) / 1000,
          })
        return this.error("StateMachineAlreadyExists", `State Machine Already Exists: '${arn}'`)
      }
      const machine = this.register({
        name,
        arn,
        definition: input.definition,
        roleArn: input.roleArn,
        type,
      })
      return this.response({
        stateMachineArn: machine.arn,
        creationDate: (machine.creationDate ?? 0) / 1000,
      })
    }
    if (operation === "DescribeStateMachine" || operation === "DeleteStateMachine") {
      const arn = typeof input.stateMachineArn === "string" ? input.stateMachineArn : ""
      if (!arn.startsWith("arn:")) return this.error("InvalidArn", `Invalid Arn: '${arn}'`)
      const machine = this.state.machines.get(arn)
      if (operation === "DeleteStateMachine") {
        if (machine) this.state.machines.delete(arn)
        return this.response({})
      }
      return machine
        ? this.response(this.describeMachine(machine))
        : this.error("StateMachineDoesNotExist", `State Machine Does Not Exist: '${arn}'`)
    }
    if (operation === "ListStateMachines")
      return this.response({
        stateMachines: this.state.machines.list({ order: "oldest" }).map(({ value }) => ({
          stateMachineArn: value.arn,
          name: value.name,
          type: value.type ?? "STANDARD",
          creationDate: (value.creationDate ?? 0) / 1000,
        })),
      })
    return undefined
  }
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST")
      return this.error("InvalidExecutionInput", "Only POST is supported")
    const operation = (request.headers.get("x-amz-target") ?? "").split(".").at(-1) ?? ""
    const input = (await request.json().catch(() => ({}))) as Input
    try {
      if (operation === "StartExecution") {
        const arn = typeof input.stateMachineArn === "string" ? input.stateMachineArn : ""
        if (!arn.startsWith("arn:")) return this.error("InvalidArn", "Invalid Arn")
        const machine = this.state.machines.get(arn)
        if (!machine)
          return this.error("StateMachineDoesNotExist", `State Machine Does Not Exist: '${arn}'`)
        const executionInput = this.json(input.input ?? "{}", "input")
        const name = typeof input.name === "string" ? input.name : this.state.ids.next("exec-", 20)
        const prior = this.state.executions
          .list({
            where: (execution) => execution.stateMachineArn === arn && execution.name === name,
          })
          .map(({ value }) => value)[0]
        if (prior) {
          const current = await this.advance(prior)
          if (current.status === "RUNNING" && current.input === executionInput)
            return this.response({ executionArn: current.arn, startDate: current.startDate / 1000 })
          return this.error("ExecutionAlreadyExists", `Execution Already Exists: '${current.arn}'`)
        }
        const definition = this.interpreted(machine)
          ? parseDefinition(machine.definition)
          : undefined
        const executionArn = `${arn.replace(":stateMachine:", ":execution:")}:${name}`
        const execution: Execution = {
          arn: executionArn,
          stateMachineArn: arn,
          name,
          input: executionInput,
          status: "RUNNING",
          startDate: this.now(),
          ...(typeof input.traceHeader === "string" ? { traceHeader: input.traceHeader } : {}),
          ...(machine.taskToken ? { taskToken: this.state.ids.next("task-", 48) } : {}),
          ...(machine.scripted?.afterMs !== undefined
            ? { dueAt: this.now() + machine.scripted.afterMs }
            : {}),
          ...(definition ? { cursor: this.interpreter.start(definition, executionInput) } : {}),
        }
        this.state.executions.insert(executionArn, execution)
        this.event(execution, "ExecutionStarted", {
          input: executionInput,
          inputDetails: { truncated: false },
          ...(machine.roleArn ? { roleArn: machine.roleArn } : {}),
        })
        if (execution.taskToken) {
          this.event(execution, "TaskScheduled", { resource: "emulates:callback" })
          this.event(execution, "TaskStarted", { taskToken: execution.taskToken })
        }
        if (definition) await this.interpreter.drive(executionArn)
        return this.response({ executionArn, startDate: execution.startDate / 1000 })
      }
      if (operation === "DescribeExecution") {
        const execution = this.execution(input.executionArn)
        return execution
          ? this.response(this.publicExecution(await this.advance(execution)))
          : this.error(
              "ExecutionDoesNotExist",
              `Execution Does Not Exist: '${String(input.executionArn)}'`,
            )
      }
      if (operation === "StopExecution") {
        const execution = this.execution(input.executionArn)
        if (!execution) return this.error("ExecutionDoesNotExist", "Execution does not exist")
        await this.advance(execution)
        const moved = this.transition(execution.arn, "ABORTED", {
          ...(typeof input.error === "string" ? { error: input.error } : {}),
          ...(typeof input.cause === "string" ? { cause: input.cause } : {}),
        })
        return this.response({
          stopDate: (moved?.stopDate ?? execution.stopDate ?? this.now()) / 1000,
        })
      }
      if (operation === "GetExecutionHistory") {
        const execution = this.execution(input.executionArn)
        if (!execution) return this.error("ExecutionDoesNotExist", "Execution does not exist")
        await this.advance(execution)
        const all = this.events(execution.arn)
        const offset = typeof input.nextToken === "string" ? Number(atob(input.nextToken)) : 0
        const max = Math.max(1, Math.min(1000, Number(input.maxResults ?? 100)))
        let selected = all.slice(offset, offset + max)
        if (input.reverseOrder === true) selected = [...all].reverse().slice(offset, offset + max)
        const events = selected.map((event) => ({
          timestamp: event.timestamp / 1000,
          type: event.type,
          id: event.id,
          previousEventId: event.previousEventId,
          ...(event.details ? { [detailsKey(event.type)]: event.details } : {}),
        }))
        return this.response({
          events,
          ...(offset + max < all.length ? { nextToken: btoa(String(offset + max)) } : {}),
        })
      }
      const machineResult = this.machineOperation(operation, input)
      if (machineResult) return machineResult
      if (["SendTaskSuccess", "SendTaskFailure", "SendTaskHeartbeat"].includes(operation)) {
        const execution = this.callback(input.taskToken)
        if (!execution) return this.error("TaskDoesNotExist", "Task Token does not exist")
        if (operation === "SendTaskHeartbeat") return this.response({})
        if (operation === "SendTaskSuccess") {
          const output = this.json(input.output ?? "{}", "output")
          this.event(execution, "TaskSucceeded", { output })
          this.transition(execution.arn, "SUCCEEDED", { output })
        } else {
          this.event(execution, "TaskFailed", { error: input.error, cause: input.cause })
          this.transition(execution.arn, "FAILED", {
            ...(typeof input.error === "string" ? { error: input.error } : {}),
            ...(typeof input.cause === "string" ? { cause: input.cause } : {}),
          })
        }
        return this.response({})
      }
      return this.error("InvalidExecutionInput", `Unknown operation ${operation}`)
    } catch (error) {
      if (error instanceof DefinitionError) return this.error("InvalidDefinition", error.message)
      const message = error instanceof Error ? error.message : "Invalid input"
      return this.error(
        message.startsWith("InvalidExecution") ? message : "InvalidExecutionInput",
        message,
      )
    }
  }
}

/** `PassStateEntered` → `stateEnteredEventDetails`, `TaskScheduled` → `taskScheduledEventDetails`. */
const detailsKey = (type: string) =>
  type.endsWith("StateEntered")
    ? "stateEnteredEventDetails"
    : type.endsWith("StateExited")
      ? "stateExitedEventDetails"
      : `${type[0]?.toLowerCase()}${type.slice(1)}EventDetails`
