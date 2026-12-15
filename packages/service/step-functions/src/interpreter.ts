/**
 * The ASL execution loop. An execution's position (`Execution.cursor`) is stored with the
 * execution, so Wait states and Retry back-off park on `dueAt` and resume when the shared
 * clock reaches it, exactly like scripted `afterMs`.
 */
import {
  applyResultPath,
  type Definition,
  errorMatches,
  matchesRule,
  parseDefinition,
  type StateDefinition,
  StatesError,
  selectPath,
  TaskFailure,
  template,
} from "./asl.js"
import type { Execution, ExecutionCursor, ExecutionStatus, StateMachine } from "./state.js"

/** Inject to run `arn:aws:states:::lambda:invoke` and bare Lambda-ARN Task states. */
export type InvokeLambda = (input: {
  functionName: string
  payload: unknown
  invocationType?: "RequestResponse" | "Event"
}) => Promise<{ statusCode: number; payload: unknown; functionError?: string }>

/** Inject to run `arn:aws:states:::sqs:sendMessage` Task states. */
export type SendSqsMessage = (input: {
  queueUrl: string
  messageBody: string
  messageAttributes?: unknown
  messageGroupId?: string
  messageDeduplicationId?: string
  delaySeconds?: number
}) => Promise<{ messageId: string; md5OfMessageBody: string; sequenceNumber?: string }>

/** What a generic `taskHandlers[resource]` receives: the expanded `Parameters` (or input). */
export type TaskHandlerInput = {
  resource: string
  parameters: unknown
  stateName: string
  executionArn: string
}
export type TaskHandler = (input: TaskHandlerInput) => Promise<unknown>

export type TaskDispatchers = {
  invokeLambda?: InvokeLambda
  sendSqsMessage?: SendSqsMessage
  taskHandlers?: Readonly<Record<string, TaskHandler>>
}

export type InterpreterHost = {
  now(): number
  region: string
  dispatchers: TaskDispatchers
  machine(arn: string): StateMachine | undefined
  execution(arn: string): Execution | undefined
  save(execution: Execution): void
  event(execution: Execution, type: string, details?: Record<string, unknown>): { id: number }
  finish(
    arn: string,
    status: Exclude<ExecutionStatus, "RUNNING">,
    values: { output?: string; error?: string; cause?: string },
  ): void
  id(prefix: string, length: number): string
}

const LAMBDA_INVOKE = "arn:aws:states:::lambda:invoke"
const SQS_SEND = "arn:aws:states:::sqs:sendMessage"
const LAMBDA_ARN = /^arn:aws[a-z-]*:lambda:[^:]+:\d{12}:function:[^:]+(:[^:]+)?$/
const json = (value: unknown) => JSON.stringify(value) ?? "null"
const iso = (ms: number) => new Date(ms).toISOString()
const truncated = { truncated: false }
const runtime = (cause: string) => new StatesError("States.Runtime", cause)
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

type Resolved = {
  /** History flavour: optimized/SDK integrations log Task*, a bare Lambda ARN logs LambdaFunction*. */
  events: "task" | "lambda"
  resourceType: string
  resource: string
  run: (parameters: unknown) => Promise<unknown>
}

/** Map a thrown dispatcher failure to an ASL error name. Best guess for non-TaskFailure throws. */
const failureOf = (error: unknown, service: "Lambda" | "SQS" | undefined): StatesError => {
  if (error instanceof StatesError) return error
  if (error instanceof TaskFailure) return new StatesError(error.error, error.cause)
  const name = error instanceof Error ? error.name : ""
  const message = error instanceof Error ? error.message : String(error)
  if (service === undefined)
    return new StatesError(name && name !== "Error" ? name : "States.TaskFailed", message)
  const fallback = service === "Lambda" ? "ServiceException" : "AmazonSQSException"
  const bare = name && name !== "Error" && name !== "TypeError" ? name : fallback
  return new StatesError(bare.startsWith(`${service}.`) ? bare : `${service}.${bare}`, message)
}

export class Interpreter {
  private readonly active = new Set<string>()
  constructor(private readonly host: InterpreterHost) {}

  isActive(arn: string) {
    return this.active.has(arn)
  }

  /** The cursor a new interpreted execution starts from. */
  start(definition: Definition, input: string): ExecutionCursor {
    return {
      state: definition.StartAt,
      input,
      phase: "enter",
      enteredAt: this.host.now(),
      enteredEventId: 0,
      attempts: [],
      retryCount: 0,
    }
  }

  /** Run until the execution finishes or parks on the clock. Re-entrant calls are no-ops. */
  async drive(arn: string) {
    if (this.active.has(arn)) return
    this.active.add(arn)
    try {
      for (let steps = 0; steps < 100_000; steps++) if (!(await this.step(arn))) return
      this.fail(arn, "States.Runtime", "emulates stopped an execution after 100000 transitions")
    } finally {
      this.active.delete(arn)
    }
  }

  private fail(arn: string, error: string, cause: string) {
    this.host.finish(arn, "FAILED", { error, cause })
  }

  private context(execution: Execution, cursor: ExecutionCursor) {
    const machine = this.host.machine(execution.stateMachineArn)
    return {
      Execution: {
        Id: execution.arn,
        Input: JSON.parse(execution.input) as unknown,
        Name: execution.name,
        RoleArn: machine?.roleArn ?? "",
        StartTime: iso(execution.startDate),
        RedriveCount: 0,
      },
      State: {
        EnteredTime: iso(cursor.enteredAt),
        Name: cursor.state,
        RetryCount: cursor.retryCount,
      },
      StateMachine: { Id: execution.stateMachineArn, Name: machine?.name ?? "" },
    }
  }

  private save(execution: Execution, cursor: ExecutionCursor, dueAt?: number) {
    const { dueAt: _old, ...rest } = execution
    const next: Execution = { ...rest, cursor, ...(dueAt !== undefined ? { dueAt } : {}) }
    this.host.save(next)
    return next
  }

  /** Leave the current state: record `<Type>StateExited`, then go to `Next` or finish. */
  private exit(
    execution: Execution,
    cursor: ExecutionCursor,
    state: StateDefinition,
    output: unknown,
    next?: string,
  ) {
    this.host.event(execution, `${state.Type}StateExited`, {
      name: cursor.state,
      output: json(output),
      outputDetails: truncated,
    })
    const target = next ?? (typeof state.Next === "string" ? state.Next : undefined)
    if (target === undefined || state.Type === "Succeed") {
      this.host.finish(execution.arn, "SUCCEEDED", { output: json(output) })
      return false
    }
    this.save(execution, {
      state: target,
      input: json(output),
      phase: "enter",
      enteredAt: this.host.now(),
      enteredEventId: 0,
      attempts: [],
      retryCount: 0,
    })
    return true
  }

  private async step(arn: string): Promise<boolean> {
    const execution = this.host.execution(arn)
    const cursor = execution?.cursor
    if (execution?.status !== "RUNNING" || !cursor) return false
    if (execution.dueAt !== undefined && execution.dueAt > this.host.now()) return false
    const machine = this.host.machine(execution.stateMachineArn)
    let definition: Definition
    try {
      definition = parseDefinition(machine?.definition)
    } catch (error) {
      this.fail(
        arn,
        "States.Runtime",
        `The state machine definition is no longer valid: ${String(error)}`,
      )
      return false
    }
    const state = definition.States[cursor.state]
    if (!state) {
      this.fail(arn, "States.Runtime", `State '${cursor.state}' is not defined`)
      return false
    }
    let current = execution
    try {
      if (definition.QueryLanguage === "JSONata" || state.QueryLanguage === "JSONata")
        throw runtime(
          "emulates interprets the JSONPath query language only; JSONata is not supported",
        )
      if (cursor.phase === "enter") {
        cursor.enteredAt = this.host.now()
        cursor.enteredEventId = this.host.event(execution, `${state.Type}StateEntered`, {
          name: cursor.state,
          input: cursor.input,
          inputDetails: truncated,
        }).id
        current = this.save(execution, cursor)
      }
      return await this.run(current, cursor, state)
    } catch (error) {
      if (!(error instanceof StatesError)) throw error
      const cause =
        error.error === "States.Runtime"
          ? `An error occurred while executing the state '${cursor.state}' (entered at the event id #${cursor.enteredEventId}). ${error.cause}`
          : error.cause
      if (this.host.execution(arn)?.status === "RUNNING") this.fail(arn, error.error, cause)
      return false
    }
  }

  private async run(
    execution: Execution,
    cursor: ExecutionCursor,
    state: StateDefinition,
  ): Promise<boolean> {
    const raw = JSON.parse(cursor.input) as unknown
    const context = this.context(execution, cursor)
    const env = (data: unknown) => ({
      data,
      context,
      uuid: () => {
        const hex = this.host
          .id("", 32)
          .replace(/[^0-9a-f]/gi, "0")
          .toLowerCase()
          .padEnd(32, "0")
        return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`
      },
    })
    const effective = () => selectPath(state.InputPath, raw, context, "InputPath")
    const output = (value: unknown) => selectPath(state.OutputPath, value, context, "OutputPath")
    switch (state.Type) {
      case "Pass": {
        const input = effective()
        const parameters =
          state.Parameters !== undefined ? template(state.Parameters, env(input)) : input
        const result = state.Result !== undefined ? state.Result : parameters
        return this.exit(
          execution,
          cursor,
          state,
          output(applyResultPath(state.ResultPath, raw, result)),
        )
      }
      case "Choice": {
        const input = effective()
        const rules = (state.Choices as Record<string, unknown>[]) ?? []
        const match = rules.find((rule) => matchesRule(rule, input, context))
        const next = (match?.Next as string | undefined) ?? (state.Default as string | undefined)
        if (next === undefined) {
          this.fail(execution.arn, "States.NoChoiceMatched", `No Matches! Input: ${json(input)}`)
          return false
        }
        return this.exit(execution, cursor, state, output(input), next)
      }
      case "Wait": {
        const input = effective()
        if (cursor.phase === "wait") return this.exit(execution, cursor, state, output(input))
        let until: number
        if (typeof state.Seconds === "number") until = cursor.enteredAt + state.Seconds * 1000
        else if (typeof state.Timestamp === "string") until = Date.parse(state.Timestamp)
        else {
          const path = String(state.SecondsPath ?? state.TimestampPath)
          const found = selectPath(path, input, context, "InputPath")
          until =
            state.SecondsPath !== undefined
              ? typeof found === "number" && found >= 0
                ? cursor.enteredAt + found * 1000
                : Number.NaN
              : typeof found === "string"
                ? Date.parse(found)
                : Number.NaN
          if (Number.isNaN(until))
            throw runtime(`The value at '${path}' is not a valid Wait duration or timestamp`)
        }
        this.save(execution, { ...cursor, phase: "wait" }, until)
        return true
      }
      case "Succeed":
        return this.exit(execution, cursor, state, output(effective()))
      case "Fail": {
        const input = raw
        const pick = (literal: unknown, path: unknown) => {
          if (typeof literal === "string") return literal
          if (typeof path !== "string") return undefined
          if (path.startsWith("States.")) {
            const value = (template({ "v.$": path }, env(input)) as { v?: unknown }).v
            return typeof value === "string" ? value : json(value)
          }
          const found = selectPath(path, input, context, "InputPath")
          return typeof found === "string" ? found : json(found)
        }
        const error = pick(state.Error, state.ErrorPath)
        const cause = pick(state.Cause, state.CausePath)
        this.host.finish(execution.arn, "FAILED", {
          ...(error !== undefined ? { error } : {}),
          ...(cause !== undefined ? { cause } : {}),
        })
        return false
      }
      case "Task":
        return this.task(execution, cursor, state, raw, effective, output, env)
      default:
        throw runtime(
          `emulates does not interpret ${state.Type} states; use Task, Pass, Choice, Wait, Succeed and Fail, or a scripted state machine`,
        )
    }
  }

  private resolve(resource: string, execution: Execution, stateName: string): Resolved {
    const { invokeLambda, sendSqsMessage, taskHandlers } = this.host.dispatchers
    const handler = taskHandlers?.[resource]
    const integration = /^arn:aws[a-z-]*:states:::([^:]+):(.+)$/.exec(resource)
    if (handler)
      return {
        events: "task",
        resourceType: integration?.[1] ?? resource.split(":")[2] ?? "custom",
        resource: integration?.[2] ?? resource,
        run: (parameters) =>
          handler({ resource, parameters, stateName, executionArn: execution.arn }).catch(
            (error: unknown) => {
              throw failureOf(error, undefined)
            },
          ),
      }
    const missing = (option: string) =>
      runtime(
        `emulates has no ${option} dispatcher for Task resource '${resource}'; pass ${option} (or taskHandlers['${resource}']) to createRuntime`,
      )
    if (resource === LAMBDA_INVOKE || LAMBDA_ARN.test(resource)) {
      if (!invokeLambda) throw missing("invokeLambda")
      const optimized = resource === LAMBDA_INVOKE
      return {
        events: optimized ? "task" : "lambda",
        resourceType: "lambda",
        resource: optimized ? "invoke" : resource,
        run: async (parameters) => {
          let functionName = resource
          let payload: unknown = parameters
          let invocationType: "RequestResponse" | "Event" | undefined
          if (optimized) {
            if (!isRecord(parameters) || typeof parameters.FunctionName !== "string")
              throw runtime(
                "The field 'FunctionName' is required for arn:aws:states:::lambda:invoke",
              )
            functionName =
              typeof parameters.Qualifier === "string"
                ? `${parameters.FunctionName}:${parameters.Qualifier}`
                : parameters.FunctionName
            payload = parameters.Payload ?? {}
            if (
              parameters.InvocationType === "Event" ||
              parameters.InvocationType === "RequestResponse"
            )
              invocationType = parameters.InvocationType
          }
          let response: Awaited<ReturnType<InvokeLambda>>
          try {
            response = await invokeLambda({
              functionName,
              payload,
              ...(invocationType ? { invocationType } : {}),
            })
          } catch (error) {
            throw failureOf(error, "Lambda")
          }
          if (response.functionError !== undefined) {
            const body = response.payload
            const errorType =
              isRecord(body) && typeof body.errorType === "string"
                ? body.errorType
                : "Lambda.Unknown"
            throw new StatesError(errorType, typeof body === "string" ? body : json(body))
          }
          if (!optimized) return response.payload
          const requestId = this.host.id("", 36)
          return {
            ExecutedVersion: "$LATEST",
            Payload: response.payload,
            SdkHttpMetadata: {
              HttpHeaders: {
                Connection: "keep-alive",
                "Content-Type": "application/json",
                Date: new Date(this.host.now()).toUTCString(),
                "X-Amz-Executed-Version": "$LATEST",
                "x-amzn-RequestId": requestId,
              },
              HttpStatusCode: response.statusCode,
            },
            SdkResponseMetadata: { RequestId: requestId },
            StatusCode: response.statusCode,
          }
        },
      }
    }
    if (resource === SQS_SEND) {
      if (!sendSqsMessage) throw missing("sendSqsMessage")
      return {
        events: "task",
        resourceType: "sqs",
        resource: "sendMessage",
        run: async (parameters) => {
          if (!isRecord(parameters) || typeof parameters.QueueUrl !== "string")
            throw runtime("The field 'QueueUrl' is required for arn:aws:states:::sqs:sendMessage")
          if (parameters.MessageBody === undefined)
            throw runtime(
              "The field 'MessageBody' is required for arn:aws:states:::sqs:sendMessage",
            )
          const body = parameters.MessageBody
          let sent: Awaited<ReturnType<SendSqsMessage>>
          try {
            sent = await sendSqsMessage({
              queueUrl: parameters.QueueUrl,
              messageBody: typeof body === "string" ? body : json(body),
              ...(parameters.MessageAttributes !== undefined
                ? { messageAttributes: parameters.MessageAttributes }
                : {}),
              ...(typeof parameters.MessageGroupId === "string"
                ? { messageGroupId: parameters.MessageGroupId }
                : {}),
              ...(typeof parameters.MessageDeduplicationId === "string"
                ? { messageDeduplicationId: parameters.MessageDeduplicationId }
                : {}),
              ...(typeof parameters.DelaySeconds === "number"
                ? { delaySeconds: parameters.DelaySeconds }
                : {}),
            })
          } catch (error) {
            throw failureOf(error, "SQS")
          }
          const requestId = this.host.id("", 36)
          return {
            MD5OfMessageBody: sent.md5OfMessageBody,
            MessageId: sent.messageId,
            ...(sent.sequenceNumber !== undefined ? { SequenceNumber: sent.sequenceNumber } : {}),
            SdkHttpMetadata: {
              HttpHeaders: {
                "Content-Type": "application/x-amz-json-1.0",
                Date: new Date(this.host.now()).toUTCString(),
                "x-amzn-RequestId": requestId,
              },
              HttpStatusCode: 200,
            },
            SdkResponseMetadata: { RequestId: requestId },
          }
        },
      }
    }
    throw runtime(
      `emulates does not dispatch Task resource '${resource}'; supported: ${LAMBDA_INVOKE}, Lambda function ARNs, ${SQS_SEND}, or any resource registered in taskHandlers`,
    )
  }

  private async task(
    execution: Execution,
    cursor: ExecutionCursor,
    state: StateDefinition,
    raw: unknown,
    effective: () => unknown,
    output: (value: unknown) => unknown,
    env: (data: unknown) => Parameters<typeof template>[1],
  ): Promise<boolean> {
    const resource = String(state.Resource)
    const resolved = this.resolve(resource, execution, cursor.state)
    const input = effective()
    const parameters =
      state.Parameters !== undefined ? template(state.Parameters, env(input)) : input
    const lambda = resolved.events === "lambda"
    const kind = { resourceType: resolved.resourceType, resource: resolved.resource }
    if (lambda) {
      this.host.event(execution, "LambdaFunctionScheduled", {
        resource,
        input: json(parameters),
        inputDetails: truncated,
        ...(typeof state.TimeoutSeconds === "number"
          ? { timeoutInSeconds: state.TimeoutSeconds }
          : {}),
      })
      this.host.event(execution, "LambdaFunctionStarted")
    } else {
      this.host.event(execution, "TaskScheduled", {
        ...kind,
        region: this.host.region,
        parameters: json(parameters),
        ...(typeof state.TimeoutSeconds === "number"
          ? { timeoutInSeconds: state.TimeoutSeconds }
          : {}),
        ...(typeof state.HeartbeatSeconds === "number"
          ? { heartbeatInSeconds: state.HeartbeatSeconds }
          : {}),
      })
      this.host.event(execution, "TaskStarted", kind)
    }
    let result: unknown
    let failure: StatesError | undefined
    try {
      result = await resolved.run(parameters)
    } catch (error) {
      if (!(error instanceof StatesError)) throw error
      if (error.error === "States.Runtime") throw error
      failure = error
    }
    // The dispatcher awaited; the execution may have been stopped meanwhile.
    const latest = this.host.execution(execution.arn)
    if (latest?.status !== "RUNNING") return false
    if (!failure) {
      this.host.event(
        latest,
        lambda ? "LambdaFunctionSucceeded" : "TaskSucceeded",
        lambda
          ? { output: json(result), outputDetails: truncated }
          : { ...kind, output: json(result), outputDetails: truncated },
      )
      const selected =
        state.ResultSelector !== undefined ? template(state.ResultSelector, env(result)) : result
      return this.exit(
        latest,
        cursor,
        state,
        output(applyResultPath(state.ResultPath, raw, selected)),
      )
    }
    this.host.event(
      latest,
      lambda ? "LambdaFunctionFailed" : "TaskFailed",
      lambda
        ? { error: failure.error, cause: failure.cause }
        : { ...kind, error: failure.error, cause: failure.cause },
    )
    return this.handle(latest, cursor, state, raw, failure)
  }

  /** Retry (first matching retrier only), then Catch, then fail the execution. */
  private handle(
    execution: Execution,
    cursor: ExecutionCursor,
    state: StateDefinition,
    raw: unknown,
    failure: StatesError,
  ): boolean {
    const retriers = Array.isArray(state.Retry) ? (state.Retry as Record<string, unknown>[]) : []
    const index = retriers.findIndex((retrier) => errorMatches(retrier.ErrorEquals, failure.error))
    const retrier = retriers[index]
    if (retrier) {
      const attempts = cursor.attempts[index] ?? 0
      const max = typeof retrier.MaxAttempts === "number" ? retrier.MaxAttempts : 3
      if (attempts < max) {
        const interval = typeof retrier.IntervalSeconds === "number" ? retrier.IntervalSeconds : 1
        const backoff = typeof retrier.BackoffRate === "number" ? retrier.BackoffRate : 2
        let delay = interval * backoff ** attempts
        if (typeof retrier.MaxDelaySeconds === "number")
          delay = Math.min(delay, retrier.MaxDelaySeconds)
        const counts = [...cursor.attempts]
        counts[index] = attempts + 1
        this.save(
          execution,
          {
            ...cursor,
            phase: "retry",
            attempts: counts.map((n) => n ?? 0),
            retryCount: cursor.retryCount + 1,
          },
          this.host.now() + Math.round(delay * 1000),
        )
        return true
      }
    }
    const catchers = Array.isArray(state.Catch) ? (state.Catch as Record<string, unknown>[]) : []
    const catcher = catchers.find((entry) => errorMatches(entry.ErrorEquals, failure.error))
    if (catcher && typeof catcher.Next === "string") {
      const caught = applyResultPath(
        catcher.ResultPath === undefined ? "$" : catcher.ResultPath,
        raw,
        { Error: failure.error, Cause: failure.cause },
      )
      // Catcher output skips OutputPath and goes straight to the catcher's Next.
      return this.exit(execution, cursor, state, caught, catcher.Next)
    }
    this.fail(execution.arn, failure.error, failure.cause)
    return false
  }
}
