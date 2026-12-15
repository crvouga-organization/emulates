import {
  type AdminRoutes,
  AwsError,
  type Clock,
  type MockControls,
  type RequestLog,
  type ServiceRuntime,
  createRuntime as serviceRuntime,
  sigV4AccessKeyId,
} from "@crvouga/emulates-service"
import type { SqliteClient } from "@crvouga/emulates-sqlite"
import { document } from "./generated/openapi.js"
import { HandlerRegistry, type HandlerTarget, type Send, targetUrl } from "./handlers.js"
import { LambdaAPI } from "./index.js"

export type RuntimeOptions = {
  sqlite?: SqliteClient
  clock?: Clock | Pick<Clock, "now">
  seed?: number | string
  region?: string
  accountId?: string
  adminPrefix?: string
  adminKey?: string
  /** Admin controls to boot with: clock, latency, faults, seed, a starting snapshot. */
  adminControls?: MockControls
  onLog?: (entry: RequestLog) => void
  /**
   * Local handlers keyed by function name or by `Handler` string (`index.handler`): an
   * in-process `(event, context) => result` or an HTTP target URL.
   */
  handlers?: Record<string, HandlerTarget>
  /** The `fetch` HTTP targets are called with. Default: the global `fetch`. */
  fetch?: Send
}

/** A function to create (or update) without the AWS API: what `POST /__admin/functions` takes. */
export type FunctionDefinition = {
  functionName: string
  /** In-process handler or HTTP target URL; registered under the function name. */
  handler?: HandlerTarget
  /** The configuration's `Handler` string. Default `index.handler`. */
  handlerName?: string
  runtime?: string
  role?: string
  timeout?: number
  memorySize?: number
  environment?: Record<string, string>
  namespace?: string
}

export type InvokeInput = {
  functionName: string
  /** JSON-serialized, unless it is already bytes. `undefined` sends an empty body. */
  payload?: unknown
  invocationType?: "RequestResponse" | "Event" | "DryRun"
  logType?: "None" | "Tail"
  qualifier?: string
  clientContext?: unknown
  namespace?: string
}
export type InvokeOutput = {
  /** 200 RequestResponse, 202 Event, 204 DryRun. */
  statusCode: number
  /** The response bytes, as the SDK's `Payload`. Empty for Event and DryRun. */
  payload: Uint8Array
  functionError?: string
  executedVersion?: string
  /** Base64 of the last 4 KB of the invocation log, with `logType: "Tail"`. */
  logResult?: string
  requestId?: string
}

/** The shape other emulators (Step Functions, API Gateway) accept as their Lambda callback. */
export type InvokeLambda = (input: {
  functionName: string
  payload: unknown
  invocationType?: "RequestResponse" | "Event"
}) => Promise<{ statusCode: number; payload: unknown; functionError?: string }>

/** An invocation the Lambda API itself refused (unknown function, bad request, throttling). */
export class LambdaServiceException extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly statusCode: number,
  ) {
    super(message)
    this.name = code
  }
}

export type Runtime = ServiceRuntime<LambdaAPI> & {
  readonly handlers: HandlerRegistry
  /** Map a function name or `Handler` string to an in-process handler or HTTP target URL. */
  registerHandler(key: string, target: HandlerTarget): void
  unregisterHandler(key: string): boolean
  /** Create a function, or update an existing one, and register its handler. */
  defineFunction(definition: FunctionDefinition): Promise<Record<string, unknown>>
  /** Invoke through the emulator's own HTTP surface (faults, journal and metrics apply). */
  invoke(input: InvokeInput): Promise<InvokeOutput>
  /** Wait for every asynchronous (`Event`) invocation to finish. */
  settle(): Promise<void>
}

const base64Json = (value: unknown) => {
  let binary = ""
  for (const byte of new TextEncoder().encode(JSON.stringify(value)))
    binary += String.fromCharCode(byte)
  return btoa(binary)
}
const problem = (status: number, message: string) =>
  Response.json({ error: { type: "emulates_admin", message } }, { status })

const define = async (api: LambdaAPI, definition: FunctionDefinition) => {
  const handler = definition.handler
  const url =
    handler !== undefined && typeof handler !== "function" ? targetUrl(handler) : undefined
  if (url !== undefined) new URL(url)
  const input: Record<string, unknown> = {
    FunctionName: definition.functionName,
    ...(definition.handlerName !== undefined ? { Handler: definition.handlerName } : {}),
    ...(definition.runtime !== undefined ? { Runtime: definition.runtime } : {}),
    ...(definition.role !== undefined ? { Role: definition.role } : {}),
    ...(definition.timeout !== undefined ? { Timeout: definition.timeout } : {}),
    ...(definition.memorySize !== undefined ? { MemorySize: definition.memorySize } : {}),
    ...(definition.environment !== undefined
      ? { Environment: { Variables: definition.environment } }
      : {}),
  }
  const name = api.parseName(definition.functionName).name
  return api.collection("functions").has(name)
    ? api.update(name, input, url ?? (typeof handler === "function" ? "" : undefined))
    : await api.create(input, url)
}

const admin = (runtime: Runtime): AdminRoutes => ({
  "GET /functions": ({ namespace }) =>
    Response.json({ functions: runtime.instance(namespace).functions() }),
  "POST /functions": async ({ namespace, body }) => {
    const input = (body ?? {}) as Record<string, unknown>
    if (typeof input.functionName !== "string" || !input.functionName)
      return problem(400, "functionName is required")
    if (input.url !== undefined && typeof input.url !== "string")
      return problem(400, "url must be a string")
    try {
      const configuration = await define(runtime.instance(namespace), {
        functionName: input.functionName,
        ...(typeof input.url === "string" ? { handler: input.url } : {}),
        ...(typeof input.handler === "string" ? { handlerName: input.handler } : {}),
        ...(typeof input.runtime === "string" ? { runtime: input.runtime } : {}),
        ...(typeof input.role === "string" ? { role: input.role } : {}),
        ...(typeof input.timeout === "number" ? { timeout: input.timeout } : {}),
        ...(typeof input.memorySize === "number" ? { memorySize: input.memorySize } : {}),
        ...(input.environment && typeof input.environment === "object"
          ? { environment: input.environment as Record<string, string> }
          : {}),
      })
      return Response.json(configuration, { status: 201 })
    } catch (error) {
      return problem(
        error instanceof AwsError ? error.status : 400,
        error instanceof Error ? error.message : "invalid function",
      )
    }
  },
  "GET /invocations": ({ namespace }) =>
    Response.json({ invocations: runtime.instance(namespace).invocations() }),
})

export const createRuntime = (options: RuntimeOptions = {}): Runtime => {
  const handlers = new HandlerRegistry(options.fetch)
  for (const [key, target] of Object.entries(options.handlers ?? {})) handlers.register(key, target)
  const base = serviceRuntime({
    name: "lambda",
    document,
    credential: sigV4AccessKeyId,
    ...(options.sqlite ? { sqlite: options.sqlite } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.adminPrefix !== undefined ? { adminPrefix: options.adminPrefix } : {}),
    ...(options.adminKey !== undefined ? { adminKey: options.adminKey } : {}),
    ...(options.adminControls !== undefined ? { adminControls: options.adminControls } : {}),
    ...(options.onLog ? { onLog: options.onLog } : {}),
    create: ({ sqlite, namespace, clock }) =>
      new LambdaAPI({
        sqlite,
        namespace,
        now: clock.now,
        handlers,
        ...(options.region ? { region: options.region } : {}),
        ...(options.accountId ? { accountId: options.accountId } : {}),
      }),
    admin: (shared) => admin(shared as Runtime),
  })
  const runtime = Object.assign(base, {
    handlers,
    registerHandler: (key: string, target: HandlerTarget) => handlers.register(key, target),
    unregisterHandler: (key: string) => handlers.unregister(key),
    defineFunction: async (definition: FunctionDefinition) => {
      const configuration = await define(base.instance(definition.namespace), definition)
      if (typeof definition.handler === "function")
        handlers.register(String(configuration.FunctionName), definition.handler)
      return configuration
    },
    invoke: async (input: InvokeInput): Promise<InvokeOutput> => {
      const query = input.qualifier ? `?Qualifier=${encodeURIComponent(input.qualifier)}` : ""
      const headers: Record<string, string> = {
        "x-amz-invocation-type": input.invocationType ?? "RequestResponse",
        ...(input.logType ? { "x-amz-log-type": input.logType } : {}),
        ...(input.namespace ? { "x-emulates-namespace": input.namespace } : {}),
        ...(input.clientContext !== undefined
          ? { "x-amz-client-context": base64Json(input.clientContext) }
          : {}),
      }
      const body: BodyInit | undefined =
        input.payload === undefined
          ? undefined
          : input.payload instanceof Uint8Array
            ? (input.payload as Uint8Array<ArrayBuffer>)
            : JSON.stringify(input.payload)
      const response = await base.fetch(
        new Request(
          `http://lambda.emulates.local/2015-03-31/functions/${encodeURIComponent(input.functionName)}/invocations${query}`,
          { method: "POST", headers, ...(body !== undefined ? { body } : {}) },
        ),
      )
      const bytes = new Uint8Array(await response.arrayBuffer())
      if (response.status >= 300) {
        let message = response.statusText
        try {
          const parsed = JSON.parse(new TextDecoder().decode(bytes)) as { message?: string }
          message = parsed.message ?? message
        } catch {}
        throw new LambdaServiceException(
          response.headers.get("x-amzn-errortype") ?? "ServiceException",
          message,
          response.status,
        )
      }
      const header = (name: string) => response.headers.get(name) ?? undefined
      const functionError = header("x-amz-function-error")
      const executedVersion = header("x-amz-executed-version")
      const logResult = header("x-amz-log-result")
      const requestId = header("x-amzn-requestid")
      return {
        statusCode: response.status,
        payload: bytes,
        ...(functionError ? { functionError } : {}),
        ...(executedVersion ? { executedVersion } : {}),
        ...(logResult ? { logResult } : {}),
        ...(requestId ? { requestId } : {}),
      }
    },
    settle: () => handlers.settle(),
  })
  return runtime
}

/**
 * Adapt a Lambda runtime to the `invokeLambda` callback other emulators accept. The payload
 * comes back parsed from JSON (`undefined` when empty). Unknown functions and other refusals
 * reject with {@link LambdaServiceException}; function errors resolve with `functionError`.
 */
export const lambdaInvoker =
  (runtime: Pick<Runtime, "invoke">, options: { namespace?: string } = {}): InvokeLambda =>
  async ({ functionName, payload, invocationType }) => {
    const result = await runtime.invoke({
      functionName,
      payload,
      ...(invocationType ? { invocationType } : {}),
      ...(options.namespace ? { namespace: options.namespace } : {}),
    })
    const text = new TextDecoder().decode(result.payload)
    let parsed: unknown
    if (text.length) {
      try {
        parsed = JSON.parse(text)
      } catch {
        parsed = text
      }
    }
    return {
      statusCode: result.statusCode,
      payload: parsed,
      ...(result.functionError ? { functionError: result.functionError } : {}),
    }
  }
