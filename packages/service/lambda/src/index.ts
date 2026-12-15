import {
  AwsError,
  type AwsInput,
  type AwsOperation,
  AwsProtocolAPI,
  type AwsProtocolOptions,
  awsRecord,
} from "@crvouga/emulates-service"
import { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
import {
  applyEnvironment,
  captureConsole,
  errorBody,
  HandlerRegistry,
  type HandlerTarget,
  type LambdaCallback,
  type LambdaContext,
  type LambdaHandler,
  targetUrl,
} from "./handlers.js"

export type {
  HandlerTarget,
  LambdaCallback,
  LambdaContext,
  LambdaHandler,
  Send,
} from "./handlers.js"
export { HandlerRegistry } from "./handlers.js"
export type {
  FunctionDefinition,
  InvokeInput,
  InvokeLambda,
  InvokeOutput,
  Runtime,
  RuntimeOptions,
} from "./runtime.js"
export { createRuntime, LambdaServiceException, lambdaInvoker } from "./runtime.js"
export { document, operationIds, supportedOperationIds }

export type APIOptions = AwsProtocolOptions & {
  /** Handlers shared across namespaces. The runtime passes one; a bare API makes its own. */
  handlers?: HandlerRegistry
}
export type InvocationType = "RequestResponse" | "Event" | "DryRun"
/** One invocation as `GET /__admin/invocations` lists it. */
export type InvocationRecord = {
  requestId: string
  functionName: string
  invocationType: InvocationType
  status: "running" | "succeeded" | "failed" | "timed_out"
  event: unknown
  payload?: string
  functionError?: string
  startedAt: number
  finishedAt?: number
}
type FunctionRecord = {
  Configuration: AwsInput
  Tags?: Record<string, string>
  /** HTTP target URL, set by the admin route or `defineFunction`. */
  Target?: string
}
type Outcome = { payload: string; functionError?: string; log: string; timedOut?: boolean }

const API_VERSION = "2015-03-31"
const LOG_TAIL_BYTES = 4096
const DEFAULT_TIMEOUT = 3
const DEFAULT_MEMORY = 128
const POLL_MS = 5
const encoder = new TextEncoder()

const iso = (ms: number) => new Date(ms).toISOString()
/** `2019-10-26T20:28:40.438+0000`, the FunctionConfiguration.LastModified format. */
const lastModified = (ms: number) => iso(ms).replace("Z", "+0000")
const hex = (token: string) =>
  [...token].map((char) => (char.charCodeAt(0) % 16).toString(16)).join("")
const uuid = (token: string) => {
  const h = hex(token).slice(0, 32).padEnd(32, "0")
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`
}
const base64 = (bytes: Uint8Array) => {
  let binary = ""
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary)
}
const fromBase64 = (value: string) => Uint8Array.from(atob(value), (char) => char.charCodeAt(0))
const tail = (text: string) => {
  const bytes = encoder.encode(text)
  return base64(bytes.length > LOG_TAIL_BYTES ? bytes.slice(-LOG_TAIL_BYTES) : bytes)
}
const strings = (value: unknown): Record<string, string> =>
  Object.fromEntries(Object.entries(awsRecord(value)).map(([key, item]) => [key, String(item)]))
const validation = (field: string, value: unknown, constraint: string) =>
  new AwsError(
    "ValidationException",
    `1 validation error detected: Value '${String(value)}' at '${field}' failed to satisfy constraint: ${constraint}`,
  )
const bounded = (input: AwsInput, key: string, field: string, min: number, max: number) => {
  if (input[key] === undefined) return undefined
  const value = Number(input[key])
  if (!Number.isInteger(value) || value < min)
    throw validation(field, input[key], `Member must have value greater than or equal to ${min}`)
  if (value > max)
    throw validation(field, input[key], `Member must have value less than or equal to ${max}`)
  return value
}
const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  })
const UPDATABLE = [
  "Role",
  "Handler",
  "Description",
  "Runtime",
  "Environment",
  "TracingConfig",
  "DeadLetterConfig",
  "KMSKeyArn",
  "VpcConfig",
  "EphemeralStorage",
  "LoggingConfig",
] as const

export class LambdaAPI extends AwsProtocolAPI {
  readonly handlers: HandlerRegistry
  constructor(options: APIOptions = {}) {
    super("lambda", options)
    this.handlers = options.handlers ?? new HandlerRegistry()
  }

  /** 32 deterministic characters from the namespace's id sequence, without the prefix. */
  token(prefix: string) {
    return this.ids.next(prefix, 32).slice(prefix.length)
  }

  functionArn(name: string, qualifier?: string) {
    return this.arn("function:", qualifier ? `${name}:${qualifier}` : name)
  }

  /** Name and qualifier from a name, `name:qualifier`, a partial ARN or a full ARN. */
  parseName(raw: string, qualifier?: string): { name: string; qualifier?: string } {
    const parts = raw.split(":")
    let name = raw
    let suffix: string | undefined
    if (raw.startsWith("arn:")) {
      name = parts[6] ?? ""
      suffix = parts[7]
    } else if (/^\d{12}:function:/.test(raw)) {
      name = parts[2] ?? ""
      suffix = parts[3]
    } else if (parts.length === 2) {
      name = parts[0] ?? ""
      suffix = parts[1]
    }
    const resolved = qualifier ?? suffix
    return { name, ...(resolved ? { qualifier: resolved } : {}) }
  }

  notFound(name: string, qualifier?: string): AwsError {
    return new AwsError(
      "ResourceNotFoundException",
      `Function not found: ${this.functionArn(name, qualifier)}`,
      404,
    )
  }

  /** The stored function, or the AWS 404. Only `$LATEST` exists: versions are not modelled. */
  find(raw: string, qualifier?: string): { name: string; record: FunctionRecord } {
    const parsed = this.parseName(raw, qualifier)
    const record = this.collection("functions").get(parsed.name) as FunctionRecord | undefined
    if (!record || (parsed.qualifier && parsed.qualifier !== "$LATEST"))
      throw this.notFound(parsed.name, parsed.qualifier)
    return { name: parsed.name, record }
  }

  /** Store a function. `Code` is kept as metadata only; it never runs. */
  async create(input: AwsInput, target?: string): Promise<AwsInput> {
    const name = this.parseName(String(input.FunctionName ?? "")).name
    if (!name) throw new AwsError("ValidationException", "FunctionName is required")
    if (!/^[a-zA-Z0-9-_]{1,64}$/.test(name))
      throw validation(
        "functionName",
        name,
        "Member must satisfy regular expression pattern: [a-zA-Z0-9-_]+",
      )
    const functions = this.collection("functions")
    if (functions.has(name))
      throw new AwsError("ResourceConflictException", `Function already exist: ${name}`, 409)
    const timeout = bounded(input, "Timeout", "timeout", 1, 900) ?? DEFAULT_TIMEOUT
    const memory = bounded(input, "MemorySize", "memorySize", 128, 10240) ?? DEFAULT_MEMORY
    const code = awsRecord(input.Code)
    const zip = typeof code.ZipFile === "string" ? fromBase64(code.ZipFile) : new Uint8Array()
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", zip))
    const now = this.now()
    const configuration: AwsInput = {
      FunctionName: name,
      FunctionArn: this.functionArn(name),
      Runtime: input.Runtime ?? "nodejs22.x",
      Role:
        input.Role ?? this.arn("role/", "emulates-lambda", "iam").replace(`:${this.region}:`, "::"),
      Handler: input.Handler ?? "index.handler",
      CodeSize: zip.length,
      Description: input.Description ?? "",
      Timeout: timeout,
      MemorySize: memory,
      LastModified: lastModified(now),
      CodeSha256: base64(digest),
      Version: "$LATEST",
      ...(input.Environment !== undefined
        ? { Environment: { Variables: strings(awsRecord(input.Environment).Variables) } }
        : {}),
      TracingConfig: input.TracingConfig ?? { Mode: "PassThrough" },
      RevisionId: uuid(this.token("revision-")),
      State: "Active",
      LastUpdateStatus: "Successful",
      PackageType: input.PackageType ?? "Zip",
      Architectures: input.Architectures ?? ["x86_64"],
      EphemeralStorage: input.EphemeralStorage ?? { Size: 512 },
      LoggingConfig: input.LoggingConfig ?? { LogFormat: "Text", LogGroup: `/aws/lambda/${name}` },
      ...Object.fromEntries(
        ["DeadLetterConfig", "KMSKeyArn", "VpcConfig"]
          .filter((key) => input[key] !== undefined)
          .map((key) => [key, input[key]]),
      ),
    }
    const tags = input.Tags !== undefined ? strings(input.Tags) : undefined
    functions.insert(name, {
      Configuration: configuration,
      ...(tags ? { Tags: tags } : {}),
      ...(target ? { Target: target } : {}),
      LogStream: `${iso(now).slice(0, 10).replace(/-/g, "/")}/[$LATEST]${hex(this.token("stream-"))}`,
    })
    return configuration
  }

  update(raw: string, input: AwsInput, target?: string): AwsInput {
    const { name, record } = this.find(raw)
    const current = record.Configuration
    if (input.RevisionId !== undefined && input.RevisionId !== current.RevisionId)
      throw new AwsError(
        "PreconditionFailedException",
        "The Revision Id provided does not match the latest Revision Id. Call the GetFunction/GetAlias API to retrieve the latest Revision Id",
        412,
      )
    const timeout = bounded(input, "Timeout", "timeout", 1, 900)
    const memory = bounded(input, "MemorySize", "memorySize", 128, 10240)
    const configuration: AwsInput = {
      ...current,
      ...Object.fromEntries(
        UPDATABLE.filter((key) => input[key] !== undefined).map((key) => [key, input[key]]),
      ),
      ...(input.Environment !== undefined
        ? { Environment: { Variables: strings(awsRecord(input.Environment).Variables) } }
        : {}),
      ...(timeout !== undefined ? { Timeout: timeout } : {}),
      ...(memory !== undefined ? { MemorySize: memory } : {}),
      LastModified: lastModified(this.now()),
      RevisionId: uuid(this.token("revision-")),
      LastUpdateStatus: "Successful",
    }
    const next: AwsInput = { ...(record as AwsInput), Configuration: configuration }
    // An empty target clears the HTTP target, so a registered in-process handler takes over.
    if (target === "") delete next.Target
    else if (target !== undefined) next.Target = target
    this.collection("functions").insert(name, next)
    return configuration
  }

  functions(): Array<{ configuration: AwsInput; target?: string }> {
    return this.collection("functions")
      .list({ order: "oldest" })
      .map(({ value }) => {
        const record = value as FunctionRecord
        return {
          configuration: record.Configuration,
          ...(record.Target ? { target: record.Target } : {}),
        }
      })
  }

  invocations(): InvocationRecord[] {
    return this.collection("invocations")
      .list({ order: "oldest" })
      .map(({ value }) => value as InvocationRecord)
  }

  async dispatch({ operation, input }: AwsOperation): Promise<unknown> {
    const functionName = String(input.FunctionName ?? "")
    const qualifier = typeof input.Qualifier === "string" ? input.Qualifier : undefined
    switch (operation) {
      case "CreateFunction": {
        const configuration = await this.create(input)
        // CreateFunction answers while the function is still being created.
        return json(
          {
            ...configuration,
            State: "Pending",
            StateReason: "The function is being created.",
            StateReasonCode: "Creating",
          },
          201,
        )
      }
      case "GetFunction": {
        const { record } = this.find(functionName, qualifier)
        return {
          Configuration: record.Configuration,
          Code: { RepositoryType: "S3" },
          ...(record.Tags ? { Tags: record.Tags } : {}),
        }
      }
      case "GetFunctionConfiguration":
        return this.find(functionName, qualifier).record.Configuration
      case "ListFunctions": {
        const all = this.collection("functions")
          .list({ order: "oldest" })
          .map(({ value }) => (value as FunctionRecord).Configuration)
        const offset = input.Marker === undefined ? 0 : Number(input.Marker)
        const max = bounded(input, "MaxItems", "maxItems", 1, 10000) ?? 50
        if (!Number.isInteger(offset) || offset < 0 || offset > all.length)
          throw new AwsError("InvalidParameterValueException", "Invalid marker")
        return {
          Functions: all.slice(offset, offset + max),
          ...(offset + max < all.length ? { NextMarker: String(offset + max) } : {}),
        }
      }
      case "UpdateFunctionConfiguration":
        return this.update(functionName, input)
      case "DeleteFunction": {
        const { name } = this.find(functionName, qualifier)
        this.collection("functions").delete(name)
        return json(null, 204)
      }
      default:
        return this.unsupported(operation)
    }
  }

  override route(method: string, pathname: string) {
    const match = new RegExp(
      `^/${API_VERSION}/functions(?:/([^/]+))?(?:/(configuration|invocations))?/?$`,
    ).exec(pathname)
    if (!match) return undefined
    const [, rawName, sub] = match
    const params = rawName ? { FunctionName: decodeURIComponent(rawName) } : {}
    const operation = !rawName
      ? method === "POST"
        ? "CreateFunction"
        : method === "GET"
          ? "ListFunctions"
          : undefined
      : sub === "configuration"
        ? method === "GET"
          ? "GetFunctionConfiguration"
          : method === "PUT"
            ? "UpdateFunctionConfiguration"
            : undefined
        : sub === "invocations"
          ? method === "POST"
            ? "Invoke"
            : undefined
          : method === "GET"
            ? "GetFunction"
            : method === "DELETE"
              ? "DeleteFunction"
              : undefined
    return { operation: operation ?? `${method} ${pathname}`, params }
  }

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const route = this.route(request.method, url.pathname)
    if (route?.operation !== "Invoke") return super.fetch(request)
    try {
      return await this.invokeRequest(request, url, String(route.params.FunctionName))
    } catch (error) {
      const failure =
        error instanceof AwsError
          ? error
          : new AwsError("ServiceException", error instanceof Error ? error.message : "Error", 500)
      return new Response(JSON.stringify({ Type: "User", message: failure.message }), {
        status: failure.status,
        headers: {
          "content-type": "application/json",
          "x-amzn-errortype": failure.code,
          "x-amzn-requestid": uuid(this.token("req-")),
        },
      })
    }
  }

  private async invokeRequest(request: Request, url: URL, functionName: string) {
    const qualifier = url.searchParams.get("Qualifier") ?? undefined
    const { name, record } = this.find(functionName, qualifier)
    const type = (request.headers.get("x-amz-invocation-type") ??
      "RequestResponse") as InvocationType
    if (!["RequestResponse", "Event", "DryRun"].includes(type))
      throw validation(
        "invocationType",
        type,
        "Member must satisfy enum value set: [Event, RequestResponse, DryRun]",
      )
    const raw = await request.text()
    let event: unknown = {}
    if (raw.length) {
      try {
        event = JSON.parse(raw)
      } catch (error) {
        throw new AwsError(
          "InvalidRequestContentException",
          `Could not parse request body into json: ${error instanceof Error ? error.message : "invalid JSON"}`,
        )
      }
    }
    const clientContextHeader = request.headers.get("x-amz-client-context")
    let clientContext: unknown
    if (clientContextHeader) {
      try {
        clientContext = JSON.parse(new TextDecoder().decode(fromBase64(clientContextHeader)))
      } catch {
        throw new AwsError(
          "InvalidRequestContentException",
          "Client context must be a valid Base64-encoded JSON object.",
        )
      }
    }
    const requestId = uuid(this.token("invocation-"))
    const ids = { "x-amzn-requestid": requestId }
    if (type === "DryRun") return new Response(null, { status: 204, headers: ids })
    const invokedArn = this.functionArn(name, qualifier)
    const invocations = this.collection("invocations")
    const started: InvocationRecord = {
      requestId,
      functionName: name,
      invocationType: type,
      status: "running",
      event,
      startedAt: this.now(),
    }
    invocations.insert(requestId, started as unknown as AwsInput)
    const run = this.run(record, event, requestId, invokedArn, clientContext).then((outcome) => {
      invocations.insert(requestId, {
        ...started,
        status: outcome.timedOut ? "timed_out" : outcome.functionError ? "failed" : "succeeded",
        payload: outcome.payload,
        ...(outcome.functionError ? { functionError: outcome.functionError } : {}),
        finishedAt: this.now(),
      } satisfies InvocationRecord as unknown as AwsInput)
      return outcome
    })
    if (type === "Event") {
      this.handlers.track(run)
      return new Response(null, { status: 202, headers: ids })
    }
    const outcome = await run
    return new Response(outcome.payload, {
      status: 200,
      headers: {
        "content-type": "application/json",
        ...ids,
        "x-amz-executed-version": "$LATEST",
        ...(outcome.functionError ? { "x-amz-function-error": outcome.functionError } : {}),
        ...(request.headers.get("x-amz-log-type") === "Tail"
          ? { "x-amz-log-result": tail(outcome.log) }
          : {}),
      },
    })
  }

  /** Which local handler runs a function: its HTTP target, then by name, then by `Handler`. */
  targetFor(record: FunctionRecord): HandlerTarget | undefined {
    return (
      record.Target ??
      this.handlers.get(String(record.Configuration.FunctionName)) ??
      this.handlers.get(
        typeof record.Configuration.Handler === "string" ? record.Configuration.Handler : undefined,
      )
    )
  }

  private async run(
    record: FunctionRecord & { LogStream?: string },
    event: unknown,
    requestId: string,
    invokedArn: string,
    clientContext: unknown,
  ): Promise<Outcome> {
    const config = record.Configuration
    const name = String(config.FunctionName)
    const timeoutMs = Number(config.Timeout ?? DEFAULT_TIMEOUT) * 1000
    const memory = Number(config.MemorySize ?? DEFAULT_MEMORY)
    const start = this.now()
    const deadline = start + timeoutMs
    const logGroupName = String(awsRecord(config.LoggingConfig).LogGroup ?? `/aws/lambda/${name}`)
    const logStreamName = String(record.LogStream ?? "")
    const lines = [`START RequestId: ${requestId} Version: $LATEST`]
    const write = (level: string, message: string) =>
      lines.push(`${iso(this.now())}\t${requestId}\t${level}\t${message}`)
    const target = this.targetFor(record)

    // Resolves "timeout" once the namespace clock reaches the deadline.
    let timer: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<"timeout">((resolve) => {
      const tick = () => {
        if (this.now() >= deadline) resolve("timeout")
        else timer = setTimeout(tick, POLL_MS)
      }
      timer = setTimeout(tick, POLL_MS)
    })
    type Settled = { ok: true; value: unknown } | { ok: false; error: unknown } | "timeout"
    let settled: Settled
    let functionError: string | undefined
    let rawPayload: string | undefined
    try {
      if (!target) {
        // What the Node.js runtime answers when the configured handler does not exist.
        settled = {
          ok: false,
          error: Object.assign(
            new Error(`${String(config.Handler)} is undefined or not exported`),
            { name: "Runtime.HandlerNotFound" },
          ),
        }
      } else if (typeof target === "function") {
        const context: LambdaContext = {
          functionName: name,
          functionVersion: "$LATEST",
          invokedFunctionArn: invokedArn,
          memoryLimitInMB: String(memory),
          awsRequestId: requestId,
          logGroupName,
          logStreamName,
          callbackWaitsForEmptyEventLoop: true,
          ...(clientContext !== undefined ? { clientContext } : {}),
          getRemainingTimeInMillis: () => Math.max(0, deadline - this.now()),
        }
        settled = await this.callInProcess(target, event, context, config, write, timedOut)
      } else {
        const http = await this.callHttp(
          targetUrl(target),
          event,
          requestId,
          invokedArn,
          deadline,
          timedOut,
        )
        if (http === "timeout") settled = "timeout"
        else {
          settled = { ok: true, value: undefined }
          rawPayload = http.payload
          functionError = http.functionError
        }
      }
    } finally {
      clearTimeout(timer)
    }
    if (settled !== "timeout" && this.now() >= deadline) settled = "timeout"
    let payload: string
    if (settled === "timeout") {
      const message = `${iso(deadline)} ${requestId} Task timed out after ${(timeoutMs / 1000).toFixed(2)} seconds`
      lines.push(message)
      payload = JSON.stringify({ errorMessage: message })
      functionError = "Unhandled"
    } else if (!settled.ok) {
      const body = errorBody(settled.error)
      write("ERROR", `Invoke Error \t${JSON.stringify(body)}`)
      payload = JSON.stringify(body)
      functionError = "Unhandled"
    } else payload = rawPayload ?? JSON.stringify(settled.value) ?? "null"
    const duration = Math.min(this.now(), deadline) - start
    lines.push(
      `END RequestId: ${requestId}`,
      `REPORT RequestId: ${requestId}\tDuration: ${duration.toFixed(2)} ms\tBilled Duration: ${Math.max(1, Math.ceil(duration))} ms\tMemory Size: ${memory} MB`,
    )
    return {
      payload,
      ...(functionError ? { functionError } : {}),
      log: `${lines.join("\n")}\n`,
      ...(settled === "timeout" ? { timedOut: true } : {}),
    }
  }

  private async callInProcess(
    handler: LambdaHandler,
    event: unknown,
    context: LambdaContext,
    config: AwsInput,
    write: (level: string, message: string) => void,
    timedOut: Promise<"timeout">,
  ) {
    const restoreEnv = applyEnvironment({
      AWS_LAMBDA_FUNCTION_NAME: context.functionName,
      AWS_LAMBDA_FUNCTION_VERSION: context.functionVersion,
      AWS_LAMBDA_FUNCTION_MEMORY_SIZE: context.memoryLimitInMB,
      AWS_LAMBDA_LOG_GROUP_NAME: context.logGroupName,
      AWS_LAMBDA_LOG_STREAM_NAME: context.logStreamName,
      AWS_REGION: this.region,
      _HANDLER: String(config.Handler ?? ""),
      ...strings(awsRecord(config.Environment).Variables),
    })
    const restoreConsole = captureConsole(write)
    try {
      const result = new Promise<unknown>((resolve, reject) => {
        const callback: LambdaCallback = (error, value) =>
          error !== undefined && error !== null ? reject(error) : resolve(value)
        const returned = handler(event, context, callback)
        if (
          handler.length < 3 ||
          (returned && typeof (returned as Promise<unknown>).then === "function")
        )
          Promise.resolve(returned).then(resolve, reject)
      })
      return await Promise.race([
        result.then(
          (value) => ({ ok: true as const, value }),
          (error: unknown) => ({ ok: false as const, error }),
        ),
        timedOut,
      ])
    } catch (error) {
      return { ok: false as const, error }
    } finally {
      restoreConsole()
      restoreEnv()
    }
  }

  private async callHttp(
    url: string,
    event: unknown,
    requestId: string,
    invokedArn: string,
    deadline: number,
    timedOut: Promise<"timeout">,
  ): Promise<{ payload: string; functionError?: string } | "timeout"> {
    const abort = new AbortController()
    const failure = (message: string) => ({
      payload: JSON.stringify({
        errorType: "EmulatesHttpTargetError",
        errorMessage: message,
        trace: [],
      }),
      functionError: "Unhandled",
    })
    const call = (async () => {
      try {
        const response = await this.handlers.send(url, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "lambda-runtime-aws-request-id": requestId,
            "lambda-runtime-deadline-ms": String(deadline),
            "lambda-runtime-invoked-function-arn": invokedArn,
          },
          body: JSON.stringify(event),
          signal: abort.signal,
        })
        const text = await response.text()
        const declared = response.headers.get("x-amz-function-error")
        if (response.ok)
          return { payload: text || "null", ...(declared ? { functionError: declared } : {}) }
        let parsed: unknown
        try {
          parsed = JSON.parse(text)
        } catch {}
        return typeof awsRecord(parsed).errorMessage === "string"
          ? { payload: text, functionError: declared ?? "Unhandled" }
          : failure(`HTTP target ${url} answered ${response.status}`)
      } catch (error) {
        return failure(
          `HTTP target ${url} failed: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    })()
    const settled = await Promise.race([call, timedOut])
    if (settled === "timeout") abort.abort()
    return settled
  }
}
