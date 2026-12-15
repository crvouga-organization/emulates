/**
 * Amazon States Language (JSONPath dialect): definition validation, paths, payload templates,
 * intrinsic functions, Choice rules and error matching. Pure functions; the execution loop
 * lives in `interpreter.ts`.
 */

/** A named ASL error (`Error`/`Cause`) raised while a state runs. */
export class StatesError extends Error {
  constructor(
    readonly error: string,
    override readonly cause: string,
  ) {
    super(`${error}: ${cause}`)
    this.name = "StatesError"
  }
}

/**
 * Throw from a `taskHandlers` entry (or an injected dispatcher) to fail the Task with an exact
 * ASL `Error` and `Cause`, which Retry and Catch then match.
 */
export class TaskFailure extends Error {
  constructor(
    readonly error: string,
    override readonly cause = "",
  ) {
    super(cause || error)
    this.name = "TaskFailure"
  }
}

/** The CreateStateMachine `InvalidDefinition` failure; `message` is the AWS-shaped text. */
export class DefinitionError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Invalid State Machine Definition: '${problems.join(", ")}'`)
    this.name = "InvalidDefinition"
  }
}

export type StateDefinition = Record<string, unknown> & { Type: string }
export type Definition = {
  StartAt: string
  States: Record<string, StateDefinition>
  Comment?: string
  TimeoutSeconds?: number
  QueryLanguage?: string
}

const STATE_TYPES = new Set([
  "Task",
  "Pass",
  "Choice",
  "Wait",
  "Succeed",
  "Fail",
  "Parallel",
  "Map",
])
const TERMINAL = new Set(["Succeed", "Fail", "Choice"])
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const validateStates = (
  states: Record<string, unknown>,
  base: string,
  problems: string[],
  startAt: unknown,
) => {
  const names = new Set(Object.keys(states))
  const target = (value: unknown, at: string) => {
    if (typeof value !== "string" || !names.has(value))
      problems.push(`MISSING_TRANSITION_TARGET: Missing 'Next' target: ${String(value)} at ${at}`)
  }
  if (typeof startAt !== "string")
    problems.push(
      `SCHEMA_VALIDATION_FAILED: The field 'StartAt' is required but was missing at ${base || "/"}`,
    )
  else if (!names.has(startAt))
    problems.push(`MISSING_TRANSITION_TARGET: State "${startAt}" is not found at ${base}/StartAt`)
  for (const [name, raw] of Object.entries(states)) {
    const at = `${base}/States/${name}`
    if (!isRecord(raw)) {
      problems.push(`SCHEMA_VALIDATION_FAILED: State must be an object at ${at}`)
      continue
    }
    const type = raw.Type
    if (typeof type !== "string" || !STATE_TYPES.has(type)) {
      problems.push(
        `SCHEMA_VALIDATION_FAILED: The value for the field 'Type' must be one of ${[...STATE_TYPES].join(", ")} at ${at}/Type`,
      )
      continue
    }
    if (!TERMINAL.has(type)) {
      if (raw.Next !== undefined && raw.End !== undefined)
        problems.push(`SCHEMA_VALIDATION_FAILED: Only one of 'Next' or 'End' is allowed at ${at}`)
      else if (raw.Next !== undefined) target(raw.Next, `${at}/Next`)
      else if (raw.End !== true)
        problems.push(
          `MISSING_TRANSITION_TARGET: State "${name}" is not reachable to an end at ${at}`,
        )
    }
    if (type === "Task" && typeof raw.Resource !== "string")
      problems.push(
        `SCHEMA_VALIDATION_FAILED: The field 'Resource' is required but was missing at ${at}`,
      )
    if (type === "Choice") {
      if (!Array.isArray(raw.Choices) || raw.Choices.length === 0)
        problems.push(
          `SCHEMA_VALIDATION_FAILED: The field 'Choices' is required but was missing at ${at}`,
        )
      else
        raw.Choices.forEach((rule, index) => {
          target(isRecord(rule) ? rule.Next : undefined, `${at}/Choices/${index}/Next`)
        })
      if (raw.Default !== undefined) target(raw.Default, `${at}/Default`)
    }
    if (type === "Wait") {
      const fields = ["Seconds", "SecondsPath", "Timestamp", "TimestampPath"].filter(
        (field) => raw[field] !== undefined,
      )
      if (fields.length !== 1)
        problems.push(
          `SCHEMA_VALIDATION_FAILED: Exactly one of 'Seconds', 'SecondsPath', 'Timestamp' or 'TimestampPath' is required at ${at}`,
        )
    }
    for (const field of ["Retry", "Catch"] as const) {
      const list = raw[field]
      if (list === undefined) continue
      if (!Array.isArray(list)) {
        problems.push(
          `SCHEMA_VALIDATION_FAILED: The field '${field}' must be an array at ${at}/${field}`,
        )
        continue
      }
      list.forEach((entry, index) => {
        if (!isRecord(entry) || !Array.isArray(entry.ErrorEquals) || entry.ErrorEquals.length === 0)
          problems.push(
            `SCHEMA_VALIDATION_FAILED: The field 'ErrorEquals' is required but was missing at ${at}/${field}/${index}`,
          )
        if (field === "Catch")
          target(isRecord(entry) ? entry.Next : undefined, `${at}/Catch/${index}/Next`)
      })
    }
    if (type === "Parallel" && Array.isArray(raw.Branches))
      raw.Branches.forEach((branch, index) => {
        if (isRecord(branch) && isRecord(branch.States))
          validateStates(branch.States, `${at}/Branches/${index}`, problems, branch.StartAt)
      })
  }
}

/** Parse and validate a definition string; throws {@link DefinitionError} like CreateStateMachine. */
export const parseDefinition = (text: unknown): Definition => {
  if (typeof text !== "string")
    throw new DefinitionError(["SCHEMA_VALIDATION_FAILED: The definition must be a JSON string"])
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    throw new DefinitionError([
      `INVALID_JSON_DESCRIPTION: ${error instanceof Error ? error.message : "Malformed JSON"}`,
    ])
  }
  if (!isRecord(parsed))
    throw new DefinitionError([
      "SCHEMA_VALIDATION_FAILED: The definition must be a JSON object at /",
    ])
  const problems: string[] = []
  if (!isRecord(parsed.States) || Object.keys(parsed.States).length === 0) {
    problems.push("SCHEMA_VALIDATION_FAILED: The field 'States' is required but was missing at /")
    if (typeof parsed.StartAt !== "string")
      problems.unshift(
        "SCHEMA_VALIDATION_FAILED: The field 'StartAt' is required but was missing at /",
      )
  } else validateStates(parsed.States, "", problems, parsed.StartAt)
  if (problems.length > 0) throw new DefinitionError(problems)
  return parsed as Definition
}

// ---------------------------------------------------------------------------------------------
// JSONPath (the reference-path subset ASL uses: `$`, `.name`, `['name']`, `[index]`)

type Segment = string | number
const parsePath = (path: string): { root: "$" | "$$"; segments: Segment[] } | undefined => {
  const root = path.startsWith("$$") ? "$$" : path.startsWith("$") ? "$" : undefined
  if (!root) return undefined
  const segments: Segment[] = []
  let rest = path.slice(root.length)
  while (rest.length > 0) {
    const dot = /^\.([^.[\]]+)/.exec(rest)
    const quoted = /^\[\s*'((?:[^'\\]|\\.)*)'\s*\]/.exec(rest)
    const index = /^\[\s*(\d+)\s*\]/.exec(rest)
    if (dot?.[1] !== undefined && dot[1] !== "*") {
      segments.push(dot[1])
      rest = rest.slice(dot[0].length)
    } else if (quoted?.[1] !== undefined) {
      segments.push(quoted[1].replace(/\\(.)/g, "$1"))
      rest = rest.slice(quoted[0].length)
    } else if (index?.[1] !== undefined) {
      segments.push(Number(index[1]))
      rest = rest.slice(index[0].length)
    } else return undefined
  }
  return { root, segments }
}

export type PathLookup = { found: true; value: unknown } | { found: false }
/** Resolve a path against the data (`$`) or the context object (`$$`). */
export const lookup = (path: string, data: unknown, context: unknown): PathLookup => {
  const parsed = parsePath(path)
  if (!parsed)
    throw new StatesError(
      "States.Runtime",
      `The JSONPath '${path}' is not supported by emulates (only $, .name, ['name'] and [index] are).`,
    )
  let current: unknown = parsed.root === "$$" ? context : data
  for (const segment of parsed.segments) {
    if (typeof segment === "number") {
      if (!Array.isArray(current) || segment >= current.length) return { found: false }
      current = current[segment]
    } else {
      if (!isRecord(current) || !Object.hasOwn(current, segment)) return { found: false }
      current = current[segment]
    }
  }
  return { found: true, value: current }
}

const json = (value: unknown) => JSON.stringify(value) ?? "null"

/** `InputPath` / `OutputPath`: null discards to `{}`, a missing path is `States.Runtime`. */
export const selectPath = (
  path: unknown,
  data: unknown,
  context: unknown,
  field: "InputPath" | "OutputPath",
): unknown => {
  if (path === undefined) return data
  if (path === null) return {}
  const found = lookup(String(path), data, context)
  if (!found.found)
    throw new StatesError(
      "States.Runtime",
      `Invalid path '${String(path)}' : No results for path: $['${String(path).replace(/^\$\.?/, "")}'] (${field})`,
    )
  return found.value
}

/** `ResultPath`: `$` replaces, `null` keeps the input, `$.a.b` merges into a copy of the input. */
export const applyResultPath = (path: unknown, input: unknown, result: unknown): unknown => {
  if (path === null) return input
  if (path === undefined || path === "$") return result
  const parsed = typeof path === "string" ? parsePath(path) : undefined
  if (parsed?.root !== "$" || parsed.segments.some((segment) => typeof segment !== "string"))
    throw new StatesError("States.Runtime", `Invalid ResultPath '${String(path)}'`)
  if (!isRecord(input))
    throw new StatesError(
      "States.Runtime",
      `Unable to apply ResultPath '${String(path)}' to input '${json(input)}': the input is not a JSON object`,
    )
  const root: Record<string, unknown> = structuredClone(input)
  let cursor = root
  const segments = parsed.segments as string[]
  segments.forEach((segment, index) => {
    if (index === segments.length - 1) cursor[segment] = result
    else {
      const next = cursor[segment]
      if (!isRecord(next)) cursor[segment] = {}
      cursor = cursor[segment] as Record<string, unknown>
    }
  })
  return root
}

// ---------------------------------------------------------------------------------------------
// Intrinsic functions

type Token =
  | { kind: "call"; name: string; args: Token[] }
  | { kind: "literal"; value: unknown }
  | { kind: "path"; path: string }

const parseIntrinsic = (source: string): Token => {
  let at = 0
  const fail = (): never => {
    throw new StatesError("States.Runtime", `Invalid intrinsic function call: ${source}`)
  }
  const space = () => {
    while (source[at] === " ") at++
  }
  const value = (): Token => {
    space()
    const char = source[at]
    if (char === "'") {
      at++
      let text = ""
      while (at < source.length && source[at] !== "'") {
        if (source[at] === "\\") at++
        text += source[at] ?? ""
        at++
      }
      if (source[at] !== "'") fail()
      at++
      return { kind: "literal", value: text }
    }
    if (char === "$") {
      const match = /^\$\$?(?:\.[A-Za-z0-9_-]+|\[[^\]]*\])*/.exec(source.slice(at))
      if (!match) return fail()
      at += match[0].length
      return { kind: "path", path: match[0] }
    }
    const word = /^(States\.[A-Za-z0-9]+)\s*\(/.exec(source.slice(at))
    if (word?.[1]) {
      at += word[0].length
      const args: Token[] = []
      space()
      if (source[at] === ")") at++
      else
        for (;;) {
          args.push(value())
          space()
          if (source[at] === ",") at++
          else if (source[at] === ")") {
            at++
            break
          } else fail()
        }
      return { kind: "call", name: word[1], args }
    }
    const literal = /^(-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(source.slice(at))
    if (literal?.[1]) {
      at += literal[1].length
      return { kind: "literal", value: JSON.parse(literal[1]) }
    }
    return fail()
  }
  const token = value()
  space()
  if (at !== source.length || token.kind !== "call") fail()
  return token
}

/** Intrinsics emulates evaluates; any other `States.*` call fails with `States.Runtime`. */
export const SUPPORTED_INTRINSICS = [
  "States.Format",
  "States.StringToJson",
  "States.JsonToString",
  "States.Array",
  "States.ArrayLength",
  "States.ArrayGetItem",
  "States.ArrayContains",
  "States.ArrayRange",
  "States.ArrayUnique",
  "States.ArrayPartition",
  "States.StringSplit",
  "States.MathAdd",
  "States.Base64Encode",
  "States.Base64Decode",
  "States.UUID",
] as const

export type IntrinsicEnv = { data: unknown; context: unknown; uuid: () => string }

const intrinsicFailure = (message: string) => new StatesError("States.IntrinsicFailure", message)
const evaluate = (token: Token, env: IntrinsicEnv): unknown => {
  if (token.kind === "literal") return token.value
  if (token.kind === "path") {
    const found = lookup(token.path, env.data, env.context)
    if (!found.found)
      throw new StatesError(
        "States.Runtime",
        `The JSONPath '${token.path}' could not be found in the input`,
      )
    return found.value
  }
  const args = token.args.map((arg) => evaluate(arg, env))
  const numbers = () => {
    if (!args.every((arg) => typeof arg === "number" && Number.isInteger(arg)))
      throw intrinsicFailure(`${token.name} requires integer arguments`)
    return args as number[]
  }
  switch (token.name) {
    case "States.Format": {
      const [template, ...rest] = args
      if (typeof template !== "string")
        throw intrinsicFailure("States.Format requires a string template")
      let index = 0
      let out = ""
      for (let i = 0; i < template.length; i++) {
        const char = template[i]
        if (char === "\\" && i + 1 < template.length) {
          out += template[++i]
        } else if (char === "{" && template[i + 1] === "}") {
          if (index >= rest.length)
            throw intrinsicFailure("States.Format has more {} than arguments")
          const arg = rest[index++]
          out += typeof arg === "string" ? arg : json(arg)
          i++
        } else out += char
      }
      if (index !== rest.length) throw intrinsicFailure("States.Format has more arguments than {}")
      return out
    }
    case "States.StringToJson": {
      if (typeof args[0] !== "string")
        throw intrinsicFailure("States.StringToJson requires a string")
      try {
        return JSON.parse(args[0])
      } catch {
        throw intrinsicFailure(`States.StringToJson could not parse '${args[0]}'`)
      }
    }
    case "States.JsonToString":
      return json(args[0])
    case "States.Array":
      return args
    case "States.ArrayLength":
      if (!Array.isArray(args[0])) throw intrinsicFailure("States.ArrayLength requires an array")
      return args[0].length
    case "States.ArrayGetItem": {
      const [list, index] = args
      if (!Array.isArray(list) || typeof index !== "number")
        throw intrinsicFailure("States.ArrayGetItem requires an array and an index")
      if (index < 0 || index >= list.length)
        throw intrinsicFailure("States.ArrayGetItem index out of bounds")
      return list[index]
    }
    case "States.ArrayContains":
      if (!Array.isArray(args[0])) throw intrinsicFailure("States.ArrayContains requires an array")
      return args[0].some((item) => json(item) === json(args[1]))
    case "States.ArrayRange": {
      const [start = 0, end = 0, step = 1] = numbers()
      if (step === 0) throw intrinsicFailure("States.ArrayRange step must not be 0")
      const out: number[] = []
      for (let n = start; step > 0 ? n <= end : n >= end; n += step) out.push(n)
      if (out.length > 1000)
        throw intrinsicFailure("States.ArrayRange produces more than 1000 items")
      return out
    }
    case "States.ArrayUnique": {
      if (!Array.isArray(args[0])) throw intrinsicFailure("States.ArrayUnique requires an array")
      const seen = new Set<string>()
      return args[0].filter((item) => !seen.has(json(item)) && seen.add(json(item)))
    }
    case "States.ArrayPartition": {
      const [list, size] = args
      if (!Array.isArray(list) || typeof size !== "number" || size < 1)
        throw intrinsicFailure("States.ArrayPartition requires an array and a positive size")
      const out: unknown[][] = []
      for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
      return out
    }
    case "States.StringSplit": {
      const [text, separators] = args
      if (typeof text !== "string" || typeof separators !== "string")
        throw intrinsicFailure("States.StringSplit requires two strings")
      const chars = [...separators].map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("")
      return chars ? text.split(new RegExp(`[${chars}]`)).filter((part) => part !== "") : [text]
    }
    case "States.MathAdd": {
      const [a = 0, b = 0] = numbers()
      return a + b
    }
    case "States.Base64Encode": {
      if (typeof args[0] !== "string")
        throw intrinsicFailure("States.Base64Encode requires a string")
      return btoa(String.fromCharCode(...new TextEncoder().encode(args[0])))
    }
    case "States.Base64Decode": {
      if (typeof args[0] !== "string")
        throw intrinsicFailure("States.Base64Decode requires a string")
      const bytes = Uint8Array.from(atob(args[0]), (c) => c.charCodeAt(0))
      return new TextDecoder().decode(bytes)
    }
    case "States.UUID":
      return env.uuid()
    default:
      throw new StatesError(
        "States.Runtime",
        `emulates does not implement the intrinsic function ${token.name}; supported: ${SUPPORTED_INTRINSICS.join(", ")}`,
      )
  }
}

/** A `"x.$"` value: an intrinsic call, a context path or a data path. */
const dynamic = (field: string, expression: unknown, env: IntrinsicEnv): unknown => {
  if (typeof expression !== "string")
    throw new StatesError("States.Runtime", `The value for the field '${field}' must be a string`)
  if (expression.startsWith("States.")) return evaluate(parseIntrinsic(expression), env)
  const found = lookup(expression, env.data, env.context)
  if (!found.found)
    throw new StatesError(
      "States.Runtime",
      `The JSONPath '${expression}' specified for the field '${field}' could not be found in the input '${json(env.data)}'`,
    )
  return found.value
}

/** Expand a payload template (`Parameters`, `ResultSelector`). */
export const template = (value: unknown, env: IntrinsicEnv): unknown => {
  if (Array.isArray(value)) return value.map((item) => template(item, env))
  if (!isRecord(value)) return value
  const out: Record<string, unknown> = {}
  for (const [key, inner] of Object.entries(value)) {
    if (key.endsWith(".$")) out[key.slice(0, -2)] = dynamic(key, inner, env)
    else out[key] = template(inner, env)
  }
  return out
}

// ---------------------------------------------------------------------------------------------
// Choice rules

const COMPARATORS = [
  "Equals",
  "LessThan",
  "GreaterThan",
  "LessThanEquals",
  "GreaterThanEquals",
] as const
const compare = (op: (typeof COMPARATORS)[number], a: number | string, b: number | string) =>
  op === "Equals"
    ? a === b
    : op === "LessThan"
      ? a < b
      : op === "GreaterThan"
        ? a > b
        : op === "LessThanEquals"
          ? a <= b
          : a >= b
const TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/
const timestamp = (value: unknown) =>
  typeof value === "string" && TIMESTAMP.test(value) ? Date.parse(value) : Number.NaN
const wildcard = (pattern: string) =>
  new RegExp(
    `^${pattern
      .split(/(\\\\|\\\*|\*)/)
      .map((part) =>
        part === "*"
          ? ".*"
          : part === "\\*"
            ? "\\*"
            : part === "\\\\"
              ? "\\\\"
              : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      )
      .join("")}$`,
    "s",
  )

/** Evaluate one Choice rule (or nested And/Or/Not) against the effective input. */
export const matchesRule = (
  rule: Record<string, unknown>,
  data: unknown,
  context: unknown,
): boolean => {
  if (Array.isArray(rule.And))
    return rule.And.every((inner) => matchesRule(inner as Record<string, unknown>, data, context))
  if (Array.isArray(rule.Or))
    return rule.Or.some((inner) => matchesRule(inner as Record<string, unknown>, data, context))
  if (isRecord(rule.Not)) return !matchesRule(rule.Not, data, context)
  if (typeof rule.Variable !== "string")
    throw new StatesError("States.Runtime", "A Choice rule is missing its 'Variable' field")
  const found = lookup(rule.Variable, data, context)
  if (rule.IsPresent !== undefined) return found.found === rule.IsPresent
  if (!found.found)
    throw new StatesError(
      "States.Runtime",
      `Invalid path '${rule.Variable}': The choice state's condition path references an invalid value.`,
    )
  const value = found.value
  const checks: Record<string, (v: unknown) => boolean> = {
    IsNull: (v) => v === null,
    IsString: (v) => typeof v === "string",
    IsNumeric: (v) => typeof v === "number",
    IsBoolean: (v) => typeof v === "boolean",
    IsTimestamp: (v) => !Number.isNaN(timestamp(v)),
  }
  for (const [name, check] of Object.entries(checks))
    if (rule[name] !== undefined) return check(value) === rule[name]
  for (const [key, raw] of Object.entries(rule)) {
    const usesPath = key.endsWith("Path") && key !== "Variable"
    const operator = usesPath ? key.slice(0, -4) : key
    let expected: unknown = raw
    if (usesPath) {
      const ref = lookup(String(raw), data, context)
      if (!ref.found)
        throw new StatesError(
          "States.Runtime",
          `Invalid path '${String(raw)}' in Choice rule ${key}`,
        )
      expected = ref.value
    }
    if (operator === "BooleanEquals") return typeof value === "boolean" && value === expected
    if (operator === "StringMatches")
      return (
        typeof value === "string" && typeof expected === "string" && wildcard(expected).test(value)
      )
    for (const op of COMPARATORS) {
      if (operator === `String${op}`)
        return (
          typeof value === "string" && typeof expected === "string" && compare(op, value, expected)
        )
      if (operator === `Numeric${op}`)
        return (
          typeof value === "number" && typeof expected === "number" && compare(op, value, expected)
        )
      if (operator === `Timestamp${op}`) {
        const a = timestamp(value)
        const b = timestamp(expected)
        return !Number.isNaN(a) && !Number.isNaN(b) && compare(op, a, b)
      }
    }
  }
  throw new StatesError("States.Runtime", `Unsupported Choice rule: ${json(rule)}`)
}

// ---------------------------------------------------------------------------------------------
// Errors

/** Retrier/Catcher matching: `States.ALL`, `States.TaskFailed` (all but `States.Timeout`). */
export const errorMatches = (errorEquals: unknown, error: string) => {
  if (error === "States.Runtime" || error === "States.DataLimitExceeded") return false
  if (!Array.isArray(errorEquals)) return false
  return errorEquals.some(
    (name) =>
      name === error ||
      name === "States.ALL" ||
      (name === "States.TaskFailed" && error !== "States.Timeout"),
  )
}
