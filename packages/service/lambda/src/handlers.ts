/**
 * Local handlers for emulated Lambda functions: the code a function runs when it is invoked.
 *
 * A zip uploaded with CreateFunction is stored, never executed. Instead each function is mapped
 * to a local handler: an in-process JavaScript function, or an HTTP target URL that receives the
 * event as a JSON POST.
 */

/** The `context` object an in-process handler receives, as in the AWS Node.js runtime. */
export type LambdaContext = {
  functionName: string
  functionVersion: string
  invokedFunctionArn: string
  /** A string, as the Node.js runtime sets it (`@types/aws-lambda` types it the same way). */
  memoryLimitInMB: string
  awsRequestId: string
  logGroupName: string
  logStreamName: string
  callbackWaitsForEmptyEventLoop: boolean
  /** Decoded `X-Amz-Client-Context`, when the caller sent one. */
  clientContext?: unknown
  /** Milliseconds before the configured Timeout, measured on the emulator's namespace clock. */
  getRemainingTimeInMillis(): number
}

export type LambdaCallback = (error?: unknown, result?: unknown) => void

/**
 * An in-process handler: `async (event, context) => result`. A handler declaring a third
 * parameter is called callback-style, as the Node.js runtime does.
 */
export type LambdaHandler = (
  // biome-ignore lint/suspicious/noExplicitAny: events are whatever JSON the caller sends.
  event: any,
  context: LambdaContext,
  callback: LambdaCallback,
) => unknown

/** A handler function, or an HTTP target: a URL string or `{ url }`. */
export type HandlerTarget = LambdaHandler | string | { url: string }

/** How HTTP targets are called. Defaults to the global `fetch`. */
export type Send = (url: string, init: RequestInit) => Promise<Response>

/** Handlers shared by every namespace of one runtime: code is not state, so a reset keeps it. */
export class HandlerRegistry {
  private readonly targets = new Map<string, HandlerTarget>()
  private readonly pending = new Set<Promise<unknown>>()
  constructor(readonly send: Send = (url, init) => fetch(url, init)) {}
  /** Map a function name, or a `Handler` string such as `index.handler`, to a handler. */
  register(key: string, target: HandlerTarget): void {
    if (typeof key !== "string" || !key)
      throw new TypeError("handler key must be a non-empty string")
    if (!isTarget(target))
      throw new TypeError("handler must be a function, a URL string or { url: string }")
    if (typeof target !== "function") new URL(targetUrl(target))
    this.targets.set(key, target)
  }
  unregister(key: string): boolean {
    return this.targets.delete(key)
  }
  get(key: string | undefined): HandlerTarget | undefined {
    return key === undefined ? undefined : this.targets.get(key)
  }
  /** Track an asynchronous (`Event`) invocation until it settles. */
  track(work: Promise<unknown>): void {
    const tracked = work.catch(() => undefined).finally(() => this.pending.delete(tracked))
    this.pending.add(tracked)
  }
  /** Resolves once every `Event` invocation started so far, and any they start, has finished. */
  async settle(): Promise<void> {
    while (this.pending.size) await Promise.all([...this.pending])
  }
}

const isTarget = (value: unknown): value is HandlerTarget =>
  typeof value === "function" ||
  typeof value === "string" ||
  (typeof value === "object" &&
    value !== null &&
    typeof (value as { url?: unknown }).url === "string")

export const targetUrl = (target: string | { url: string }): string =>
  typeof target === "string" ? target : target.url

type ProcessLike = { env?: Record<string, string | undefined> }

/**
 * Put a function's environment on `process.env` for the length of one in-process call, then
 * put back exactly what was there. Hosts without `process` (Workers, browsers) skip it.
 */
export const applyEnvironment = (variables: Record<string, string>): (() => void) => {
  const env = (globalThis as { process?: ProcessLike }).process?.env
  if (!env) return () => {}
  const prior = new Map<string, string | undefined>()
  for (const [key, value] of Object.entries(variables)) {
    prior.set(key, Object.hasOwn(env, key) ? env[key] : undefined)
    env[key] = value
  }
  return () => {
    for (const [key, value] of prior) {
      if (value === undefined) delete env[key]
      else env[key] = value
    }
  }
}

type LogSink = (level: string, message: string) => void
const LEVELS = {
  log: "INFO",
  info: "INFO",
  warn: "WARN",
  error: "ERROR",
  debug: "DEBUG",
  trace: "TRACE",
} as const
type ConsoleMethod = keyof typeof LEVELS
const sinks: LogSink[] = []
let originals: Partial<Record<ConsoleMethod, (...args: unknown[]) => void>> | undefined

const formatArg = (value: unknown): string => {
  if (typeof value === "string") return value
  if (value instanceof Error) return value.stack ?? `${value.name}: ${value.message}`
  try {
    return JSON.stringify(value) ?? String(value)
  } catch {
    return String(value)
  }
}

/**
 * Capture `console` output for one in-process call. Lines still reach the real console.
 * Overlapping calls share the process console: a line goes to the most recently started one.
 */
export const captureConsole = (sink: LogSink): (() => void) => {
  const target = console as unknown as Record<ConsoleMethod, (...args: unknown[]) => void>
  if (!originals) {
    originals = {}
    for (const method of Object.keys(LEVELS) as ConsoleMethod[]) {
      const original = target[method]
      originals[method] = original
      target[method] = (...args: unknown[]) => {
        sinks.at(-1)?.(LEVELS[method], args.map(formatArg).join(" "))
        original.apply(console, args)
      }
    }
  }
  sinks.push(sink)
  return () => {
    const index = sinks.lastIndexOf(sink)
    if (index >= 0) sinks.splice(index, 1)
    if (!sinks.length && originals) {
      for (const [method, original] of Object.entries(originals))
        target[method as ConsoleMethod] = original as (...args: unknown[]) => void
      originals = undefined
    }
  }
}

/** The body Node.js returns for an unhandled error: `{ errorType, errorMessage, trace }`. */
export const errorBody = (error: unknown) =>
  error instanceof Error
    ? {
        errorType: error.name || "Error",
        errorMessage: error.message,
        trace: (error.stack ?? `${error.name}: ${error.message}`).split("\n"),
      }
    : { errorType: typeof error, errorMessage: String(error), trace: [] as string[] }
