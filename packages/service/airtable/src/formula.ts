// Airtable filterByFormula parser and evaluator.
// Reference: https://support.airtable.com/docs/formula-field-reference

export type FormulaValue = string | number | boolean | null | readonly unknown[]

export type FormulaRecord = {
  id: string
  createdTime: string
  fields: Record<string, unknown>
}

export class FormulaError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "FormulaError"
  }
}

type Token =
  | { kind: "string"; value: string }
  | { kind: "number"; value: number }
  | { kind: "field"; name: string }
  | { kind: "ident"; name: string }
  | { kind: "op"; op: "=" | "!=" | "<" | "<=" | ">" | ">=" | "&" | "+" | "-" | "*" | "/" }
  | { kind: "lparen" }
  | { kind: "rparen" }
  | { kind: "comma" }
  | { kind: "eof" }

type Expr =
  | { kind: "literal"; value: string | number | boolean | null }
  | { kind: "field"; name: string }
  | { kind: "unary"; op: "+" | "-"; arg: Expr }
  | {
      kind: "binary"
      op: "=" | "!=" | "<" | "<=" | ">" | ">=" | "&" | "+" | "-" | "*" | "/"
      left: Expr
      right: Expr
    }
  | { kind: "call"; name: string; args: Expr[] }

const tokenize = (input: string): Token[] => {
  const tokens: Token[] = []
  let i = 0
  while (i < input.length) {
    const ch = input[i] ?? ""
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++
      continue
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen" })
      i++
      continue
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen" })
      i++
      continue
    }
    if (ch === ",") {
      tokens.push({ kind: "comma" })
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      const quote = ch
      i++
      let value = ""
      let closed = false
      while (i < input.length) {
        const c = input[i] ?? ""
        if (c === "\\") {
          i++
          if (i >= input.length) throw new FormulaError("Unterminated escape sequence in string")
          const esc = input[i] ?? ""
          if (esc === "n") value += "\n"
          else if (esc === "r") value += "\r"
          else if (esc === "t") value += "\t"
          else value += esc
          i++
        } else if (c === quote) {
          closed = true
          i++
          break
        } else {
          value += c
          i++
        }
      }
      if (!closed) throw new FormulaError("Unterminated string literal")
      tokens.push({ kind: "string", value })
      continue
    }
    if (ch === "{") {
      i++
      const start = i
      while (i < input.length && input[i] !== "}") {
        if (input[i] === "{") throw new FormulaError("Nested '{' in field reference")
        i++
      }
      if (i >= input.length) throw new FormulaError("Unterminated field reference")
      const name = input.slice(start, i)
      if (!name) throw new FormulaError("Empty field reference")
      i++
      tokens.push({ kind: "field", name })
      continue
    }
    if (ch === "!" && input[i + 1] === "=") {
      tokens.push({ kind: "op", op: "!=" })
      i += 2
      continue
    }
    if (ch === "<" && input[i + 1] === "=") {
      tokens.push({ kind: "op", op: "<=" })
      i += 2
      continue
    }
    if (ch === ">" && input[i + 1] === "=") {
      tokens.push({ kind: "op", op: ">=" })
      i += 2
      continue
    }
    if (
      ch === "=" ||
      ch === "<" ||
      ch === ">" ||
      ch === "&" ||
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/"
    ) {
      tokens.push({ kind: "op", op: ch })
      i++
      continue
    }
    if (
      (ch >= "0" && ch <= "9") ||
      (ch === "." && input[i + 1] !== undefined && /\d/.test(input[i + 1] ?? ""))
    ) {
      const start = i
      while (i < input.length && /\d/.test(input[i] ?? "")) i++
      if (input[i] === ".") {
        i++
        while (i < input.length && /\d/.test(input[i] ?? "")) i++
      }
      if (input[i] === "e" || input[i] === "E") {
        i++
        if (input[i] === "+" || input[i] === "-") i++
        const expStart = i
        while (i < input.length && /\d/.test(input[i] ?? "")) i++
        if (i === expStart) throw new FormulaError("Invalid numeric exponent")
      }
      const raw = input.slice(start, i)
      const value = Number(raw)
      if (!Number.isFinite(value)) throw new FormulaError(`Invalid number: ${raw}`)
      tokens.push({ kind: "number", value })
      continue
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i
      while (i < input.length && /[A-Za-z0-9_]/.test(input[i] ?? "")) i++
      tokens.push({ kind: "ident", name: input.slice(start, i) })
      continue
    }
    throw new FormulaError(`Unexpected character in formula: ${ch}`)
  }
  tokens.push({ kind: "eof" })
  return tokens
}

type AritySpec = { min: number; max?: number }

const FUNCTION_ARITY: Record<string, AritySpec> = {
  AND: { min: 1 },
  OR: { min: 1 },
  NOT: { min: 1, max: 1 },
  XOR: { min: 1 },
  IF: { min: 2, max: 3 },
  SWITCH: { min: 3 },
  TRUE: { min: 0, max: 0 },
  FALSE: { min: 0, max: 0 },
  BLANK: { min: 0, max: 0 },
  RECORD_ID: { min: 0, max: 0 },
  CREATED_TIME: { min: 0, max: 0 },
  LOWER: { min: 1, max: 1 },
  UPPER: { min: 1, max: 1 },
  TRIM: { min: 1, max: 1 },
  LEN: { min: 1, max: 1 },
  FIND: { min: 2, max: 3 },
  SEARCH: { min: 2, max: 3 },
  LEFT: { min: 2, max: 2 },
  RIGHT: { min: 2, max: 2 },
  MID: { min: 3, max: 3 },
  CONCATENATE: { min: 1 },
  SUBSTITUTE: { min: 3, max: 4 },
  REGEX_MATCH: { min: 2, max: 2 },
  ABS: { min: 1, max: 1 },
  ROUND: { min: 1, max: 2 },
  FLOOR: { min: 1, max: 2 },
  ROUNDDOWN: { min: 1, max: 2 },
  CEILING: { min: 1, max: 2 },
  ROUNDUP: { min: 1, max: 2 },
  INT: { min: 1, max: 1 },
  MOD: { min: 2, max: 2 },
  MIN: { min: 1 },
  MAX: { min: 1 },
  SUM: { min: 1 },
  AVERAGE: { min: 1 },
  VALUE: { min: 1, max: 1 },
}

const parse = (tokens: Token[], knownFields: Set<string>): Expr => {
  let pos = 0
  const peek = (): Token => tokens[pos] ?? { kind: "eof" }
  const next = (): Token => tokens[pos++] ?? { kind: "eof" }

  const parseComparison = (): Expr => {
    let left = parseConcat()
    while (true) {
      const t = peek()
      if (
        t.kind === "op" &&
        (t.op === "=" ||
          t.op === "!=" ||
          t.op === "<" ||
          t.op === "<=" ||
          t.op === ">" ||
          t.op === ">=")
      ) {
        next()
        const right = parseConcat()
        left = { kind: "binary", op: t.op, left, right }
      } else break
    }
    return left
  }

  const parseConcat = (): Expr => {
    let left = parseAdditive()
    while (true) {
      const t = peek()
      if (t.kind === "op" && t.op === "&") {
        next()
        const right = parseAdditive()
        left = { kind: "binary", op: "&", left, right }
      } else break
    }
    return left
  }

  const parseAdditive = (): Expr => {
    let left = parseMultiplicative()
    while (true) {
      const t = peek()
      if (t.kind === "op" && (t.op === "+" || t.op === "-")) {
        next()
        const right = parseMultiplicative()
        left = { kind: "binary", op: t.op, left, right }
      } else break
    }
    return left
  }

  const parseMultiplicative = (): Expr => {
    let left = parseUnary()
    while (true) {
      const t = peek()
      if (t.kind === "op" && (t.op === "*" || t.op === "/")) {
        next()
        const right = parseUnary()
        left = { kind: "binary", op: t.op, left, right }
      } else break
    }
    return left
  }

  const parseUnary = (): Expr => {
    const t = peek()
    if (t.kind === "op" && (t.op === "-" || t.op === "+")) {
      next()
      return { kind: "unary", op: t.op, arg: parseUnary() }
    }
    return parsePrimary()
  }

  const parsePrimary = (): Expr => {
    const t = peek()
    if (t.kind === "string") {
      next()
      return { kind: "literal", value: t.value }
    }
    if (t.kind === "number") {
      next()
      return { kind: "literal", value: t.value }
    }
    if (t.kind === "field") {
      next()
      if (!knownFields.has(t.name)) throw new FormulaError(`Unknown field name: {${t.name}}`)
      return { kind: "field", name: t.name }
    }
    if (t.kind === "ident") {
      next()
      if (peek().kind === "lparen") {
        next()
        const args: Expr[] = []
        if (peek().kind !== "rparen") {
          args.push(parseComparison())
          while (peek().kind === "comma") {
            next()
            args.push(parseComparison())
          }
        }
        if (peek().kind !== "rparen")
          throw new FormulaError(`Expected ')' after arguments to ${t.name}`)
        next()
        const fn = t.name.toUpperCase()
        const arity = FUNCTION_ARITY[fn]
        if (!arity) throw new FormulaError(`Unsupported formula function in emulator: ${fn}`)
        if (args.length < arity.min || (arity.max !== undefined && args.length > arity.max)) {
          const expected =
            arity.max === undefined
              ? `at least ${arity.min}`
              : arity.min === arity.max
                ? `${arity.min}`
                : `${arity.min} to ${arity.max}`
          throw new FormulaError(`${fn} expects ${expected} argument(s), got ${args.length}`)
        }
        return { kind: "call", name: fn, args }
      }
      if (knownFields.has(t.name)) return { kind: "field", name: t.name }
      const upper = t.name.toUpperCase()
      if (upper === "TRUE") return { kind: "literal", value: true }
      if (upper === "FALSE") return { kind: "literal", value: false }
      throw new FormulaError(`Unknown field name: ${t.name}`)
    }
    if (t.kind === "lparen") {
      next()
      const inner = parseComparison()
      if (peek().kind !== "rparen") throw new FormulaError("Expected ')'")
      next()
      return inner
    }
    throw new FormulaError("Unexpected end of formula or invalid expression")
  }

  const expr = parseComparison()
  if (peek().kind !== "eof") throw new FormulaError("Unexpected trailing tokens in formula")
  return expr
}

const isBlank = (v: FormulaValue): boolean =>
  v === null || v === "" || (Array.isArray(v) && v.length === 0)

export const isTruthy = (v: FormulaValue): boolean => {
  if (v === null) return false
  if (typeof v === "boolean") return v
  if (typeof v === "number") return v !== 0 && !Number.isNaN(v)
  if (typeof v === "string") return v.length > 0
  return v.length > 0
}

const toStringValue = (v: FormulaValue): string => {
  if (v === null) return ""
  if (typeof v === "string") return v
  if (typeof v === "number") return Number.isNaN(v) ? "" : String(v)
  if (typeof v === "boolean") return v ? "1" : "0"
  return v.map((item) => (item === null || item === undefined ? "" : String(item))).join(", ")
}

const toNumberValue = (v: FormulaValue): number => {
  if (v === null) return 0
  if (typeof v === "number") return v
  if (typeof v === "boolean") return v ? 1 : 0
  if (typeof v === "string") {
    const trimmed = v.trim()
    if (!trimmed) return 0
    return Number(trimmed)
  }
  return Number(toStringValue(v))
}

const areEqual = (left: FormulaValue, right: FormulaValue): boolean => {
  if (left === null && right === null) return true
  if (left === null) return isBlank(right) || right === false
  if (right === null) return isBlank(left) || left === false
  if (typeof left === "boolean" && typeof right === "boolean") return left === right
  if (typeof left === "boolean" && typeof right === "number") return (left ? 1 : 0) === right
  if (typeof left === "number" && typeof right === "boolean") return left === (right ? 1 : 0)
  if (typeof left === "number" && typeof right === "number") return left === right
  if (typeof left === "string" && typeof right === "string") return left === right
  if (Array.isArray(left) && typeof right === "string") return toStringValue(left) === right
  if (typeof left === "string" && Array.isArray(right)) return left === toStringValue(right)
  if (Array.isArray(left) && Array.isArray(right))
    return toStringValue(left) === toStringValue(right)
  return false
}

const compareOrder = (left: FormulaValue, right: FormulaValue): number => {
  if (
    typeof left === "number" ||
    typeof right === "number" ||
    typeof left === "boolean" ||
    typeof right === "boolean"
  ) {
    const a = toNumberValue(left)
    const b = toNumberValue(right)
    if (Number.isNaN(a) || Number.isNaN(b)) return Number.NaN
    return a < b ? -1 : a > b ? 1 : 0
  }
  const a = toStringValue(left)
  const b = toStringValue(right)
  return a < b ? -1 : a > b ? 1 : 0
}

const normalizeCell = (raw: unknown): FormulaValue => {
  if (raw === undefined || raw === null) return null
  if (typeof raw === "string" || typeof raw === "number" || typeof raw === "boolean") return raw
  if (Array.isArray(raw)) return raw
  return String(raw)
}

const evalExpr = (expr: Expr, record: FormulaRecord): FormulaValue => {
  switch (expr.kind) {
    case "literal":
      return expr.value
    case "field":
      return Object.hasOwn(record.fields, expr.name)
        ? normalizeCell(record.fields[expr.name])
        : null
    case "unary": {
      const val = toNumberValue(evalExpr(expr.arg, record))
      return expr.op === "-" ? -val : +val
    }
    case "binary": {
      const left = evalExpr(expr.left, record)
      const right = evalExpr(expr.right, record)
      switch (expr.op) {
        case "=":
          return areEqual(left, right)
        case "!=":
          return !areEqual(left, right)
        case "<":
          return compareOrder(left, right) < 0
        case "<=":
          return compareOrder(left, right) <= 0
        case ">":
          return compareOrder(left, right) > 0
        case ">=":
          return compareOrder(left, right) >= 0
        case "&":
          return toStringValue(left) + toStringValue(right)
        case "+":
          return toNumberValue(left) + toNumberValue(right)
        case "-":
          return toNumberValue(left) - toNumberValue(right)
        case "*":
          return toNumberValue(left) * toNumberValue(right)
        case "/": {
          const denom = toNumberValue(right)
          return denom === 0 ? Number.NaN : toNumberValue(left) / denom
        }
      }
      return null
    }
    case "call":
      return evalCall(expr.name, expr.args, record)
  }
}

const evalCall = (name: string, args: Expr[], record: FormulaRecord): FormulaValue => {
  const ev = (i: number): FormulaValue => {
    const arg = args[i]
    return arg ? evalExpr(arg, record) : null
  }
  switch (name) {
    case "AND":
      return args.every((a) => isTruthy(evalExpr(a, record)))
    case "OR":
      return args.some((a) => isTruthy(evalExpr(a, record)))
    case "NOT":
      return !isTruthy(ev(0))
    case "XOR": {
      let count = 0
      for (const a of args) if (isTruthy(evalExpr(a, record))) count++
      return count % 2 === 1
    }
    case "IF":
      return isTruthy(ev(0)) ? ev(1) : args[2] ? ev(2) : null
    case "SWITCH": {
      const target = ev(0)
      for (let i = 1; i + 1 < args.length; i += 2) {
        if (areEqual(target, ev(i))) return ev(i + 1)
      }
      return args.length % 2 === 0 ? ev(args.length - 1) : null
    }
    case "TRUE":
      return true
    case "FALSE":
      return false
    case "BLANK":
      return null
    case "RECORD_ID":
      return record.id
    case "CREATED_TIME":
      return record.createdTime
    case "LOWER":
      return toStringValue(ev(0)).toLowerCase()
    case "UPPER":
      return toStringValue(ev(0)).toUpperCase()
    case "TRIM":
      return toStringValue(ev(0)).trim()
    case "LEN":
      return toStringValue(ev(0)).length
    case "FIND": {
      const needle = toStringValue(ev(0))
      const haystack = toStringValue(ev(1))
      const start = args[2] ? Math.max(1, Math.trunc(toNumberValue(ev(2)))) : 1
      const idx = haystack.indexOf(needle, start - 1)
      return idx === -1 ? 0 : idx + 1
    }
    case "SEARCH": {
      const needle = toStringValue(ev(0)).toLowerCase()
      const haystack = toStringValue(ev(1)).toLowerCase()
      const start = args[2] ? Math.max(1, Math.trunc(toNumberValue(ev(2)))) : 1
      const idx = haystack.indexOf(needle, start - 1)
      return idx === -1 ? null : idx + 1
    }
    case "LEFT": {
      const str = toStringValue(ev(0))
      const count = Math.max(0, Math.trunc(toNumberValue(ev(1))))
      return str.slice(0, count)
    }
    case "RIGHT": {
      const str = toStringValue(ev(0))
      const count = Math.max(0, Math.trunc(toNumberValue(ev(1))))
      return count === 0 ? "" : str.slice(-count)
    }
    case "MID": {
      const str = toStringValue(ev(0))
      const start = Math.max(1, Math.trunc(toNumberValue(ev(1))))
      const count = Math.max(0, Math.trunc(toNumberValue(ev(2))))
      return str.slice(start - 1, start - 1 + count)
    }
    case "CONCATENATE":
      return args.map((a) => toStringValue(evalExpr(a, record))).join("")
    case "SUBSTITUTE": {
      const str = toStringValue(ev(0))
      const oldText = toStringValue(ev(1))
      const newText = toStringValue(ev(2))
      if (!oldText) return str
      if (!args[3]) return str.replaceAll(oldText, newText)
      const targetIndex = Math.trunc(toNumberValue(ev(3)))
      if (targetIndex < 1) return str
      let occurrence = 0
      let pos = 0
      while (pos <= str.length) {
        const idx = str.indexOf(oldText, pos)
        if (idx === -1) return str
        occurrence++
        if (occurrence === targetIndex)
          return str.slice(0, idx) + newText + str.slice(idx + oldText.length)
        pos = idx + oldText.length
      }
      return str
    }
    case "REGEX_MATCH": {
      const str = toStringValue(ev(0))
      const pattern = toStringValue(ev(1))
      try {
        return new RegExp(pattern).test(str)
      } catch {
        throw new FormulaError(`Invalid regular expression: ${pattern}`)
      }
    }
    case "ABS":
      return Math.abs(toNumberValue(ev(0)))
    case "ROUND": {
      const n = toNumberValue(ev(0))
      const precision = args[1] ? Math.trunc(toNumberValue(ev(1))) : 0
      const factor = 10 ** precision
      return Math.round(n * factor) / factor
    }
    case "FLOOR":
    case "ROUNDDOWN": {
      const n = toNumberValue(ev(0))
      const precision = args[1] ? Math.trunc(toNumberValue(ev(1))) : 0
      const factor = 10 ** precision
      return Math.floor(n * factor) / factor
    }
    case "CEILING":
    case "ROUNDUP": {
      const n = toNumberValue(ev(0))
      const precision = args[1] ? Math.trunc(toNumberValue(ev(1))) : 0
      const factor = 10 ** precision
      return Math.ceil(n * factor) / factor
    }
    case "INT":
      return Math.floor(toNumberValue(ev(0)))
    case "MOD": {
      const a = toNumberValue(ev(0))
      const b = toNumberValue(ev(1))
      return b === 0 ? Number.NaN : a % b
    }
    case "MIN":
      return Math.min(...args.map((a) => toNumberValue(evalExpr(a, record))))
    case "MAX":
      return Math.max(...args.map((a) => toNumberValue(evalExpr(a, record))))
    case "SUM":
      return args.reduce((sum, a) => sum + toNumberValue(evalExpr(a, record)), 0)
    case "AVERAGE":
      return args.reduce((sum, a) => sum + toNumberValue(evalExpr(a, record)), 0) / args.length
    case "VALUE":
      return toNumberValue(ev(0))
    default:
      throw new FormulaError(`Unsupported formula function in emulator: ${name}`)
  }
}

export const compileFormula = (
  formula: string,
  knownFieldNames: Iterable<string>,
): ((record: FormulaRecord) => boolean) => {
  const trimmed = formula.trim()
  if (!trimmed) return () => true
  const tokens = tokenize(trimmed)
  const expr = parse(tokens, new Set(knownFieldNames))
  return (record) => isTruthy(evalExpr(expr, record))
}
