import {
  type APIOptions,
  bootSqlite,
  type CollectionIndex,
  firstWhere,
  sigV4AccessKeyId,
} from "@crvouga/emulates-service"
import { clearNamespace } from "@crvouga/emulates-sqlite"
import {
  compareSortable,
  compileCondition,
  compileKeyCondition,
  compileProjection,
  condition,
  type Sortable,
  sortable,
} from "./expression.js"
import { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
import { addNumbers, DynamoNumber, plainNumber, subtractNumbers } from "./numbers.js"
import {
  type AttributeValue,
  type DynamoItem,
  DynamoState,
  type DynamoTable,
  type Item,
  type KeySchemaElement,
  type StoredItem,
} from "./state.js"

export type { DynamoRuntime, DynamoRuntimeOptions } from "./runtime.js"
export { createRuntime, DYNAMODB_PRESETS } from "./runtime.js"
export type {
  AttributeValue,
  DynamoIndex,
  DynamoItem,
  DynamoTable,
  Item,
  KeySchemaElement,
  StreamRecord,
} from "./state.js"
export { document, operationIds, supportedOperationIds }
export const DYNAMODB_NAMESPACE = "dynamodb"
export const accessKeyCredential = sigV4AccessKeyId
export type DynamoSeedTable = {
  name: string
  keySchema: KeySchemaElement[]
  attributeDefinitions?: { AttributeName: string; AttributeType: string }[]
  globalSecondaryIndexes?: DynamoTable["globalSecondaryIndexes"]
  items?: Item[]
  ttlAttribute?: string
}
export type DynamoAPIOptions = APIOptions & {
  region?: string
  accountId?: string
  tables?: readonly DynamoSeedTable[]
  onStreamRecord?: (record: ReturnType<DynamoAPI["emit"]>) => void
}
type Input = Record<string, unknown>
type Names = Record<string, string>
type Values = Record<string, AttributeValue>

const clone = <T>(value: T): T => structuredClone(value)
const scalar = (value: AttributeValue | undefined): string | number | boolean | undefined =>
  value?.S ?? (value?.N !== undefined ? Number(value.N) : (value?.BOOL ?? value?.B))
const resolveName = (name: string, names: Names) =>
  name
    .split(".")
    .map((part) => names[part] ?? part)
    .join(".")
const get = (item: Item, path: string, names: Names): AttributeValue | undefined => {
  const parts = resolveName(path.trim(), names).split(".")
  let value: AttributeValue | undefined = item[parts.shift() as string]
  for (const part of parts) value = value?.M?.[part]
  return value
}
const set = (item: Item, path: string, value: AttributeValue, names: Names) => {
  const parts = resolveName(path.trim(), names).split(".")
  const leaf = parts.pop() as string
  if (parts.length === 0) {
    item[leaf] = clone(value)
    return
  }
  let current = item
  for (const part of parts) {
    const existing = current[part]
    if (!existing?.M) current[part] = { M: {} }
    current = current[part]?.M as Item
  }
  current[leaf] = clone(value)
}
/** The attributes an item is ordered by, or `undefined` when it lacks one of them. */
const keyOf = (item: StoredItem, attributes: readonly string[]): Sortable[] | undefined => {
  const key: Sortable[] = []
  for (const attribute of attributes) {
    const value = item[attribute]
    if (value === undefined) return undefined
    // DynamoDB takes only N, S and B in a key. Anything else has no order, only a place.
    key.push(sortable(value) ?? JSON.stringify(value))
  }
  return key
}
const typeRank = (value: Sortable) =>
  value instanceof DynamoNumber ? 0 : typeof value === "string" ? 1 : 2
const comparePart = (left: Sortable, right: Sortable) =>
  compareSortable(left, right) ?? typeRank(left) - typeRank(right)
const compareKeys = (left: readonly Sortable[], right: readonly Sortable[]) => {
  for (let at = 0; at < left.length; at++) {
    const sign = comparePart(left[at] as Sortable, right[at] as Sortable)
    if (sign !== 0) return sign
  }
  return 0
}
const remove = (item: Item, path: string, names: Names) => {
  const parts = resolveName(path.trim(), names).split(".")
  const leaf = parts.pop() as string
  let current: Item | undefined = item
  for (const part of parts) current = current?.[part]?.M
  if (current) delete current[leaf]
}
/**
 * The right-hand side of a SET action, as DynamoDB's grammar defines it:
 *   value   ::= operand | operand '+' operand | operand '-' operand
 *   operand ::= path | :placeholder | if_not_exists(path, operand) | list_append(operand, operand)
 */
type SetOperand =
  | { kind: "path"; path: string }
  | { kind: "value"; name: string }
  | { kind: "call"; fn: "if_not_exists" | "list_append"; args: [SetOperand, SetOperand] }
type SetValue = { left: SetOperand; op?: "+" | "-"; right?: SetOperand }
const updateSyntax = (near: string) =>
  new SyntaxError(`Invalid UpdateExpression: Syntax error; token: "${near.trim().split(/\s/)[0]}"`)
const parseSetValue = (source: string): SetValue => {
  let at = 0
  const skip = () => {
    while (/\s/.test(source[at] ?? "")) at++
  }
  const operand = (): SetOperand => {
    skip()
    const token = /^[:#\w][\w#:.[\]]*/.exec(source.slice(at))?.[0]
    if (!token) throw updateSyntax(source.slice(at) || "<EOF>")
    at += token.length
    skip()
    if (source[at] !== "(")
      return token.startsWith(":") ? { kind: "value", name: token } : { kind: "path", path: token }
    if (token !== "if_not_exists" && token !== "list_append")
      throw new SyntaxError(`Invalid UpdateExpression: Invalid function name; function: ${token}`)
    at++
    const args = [operand()]
    skip()
    while (source[at] === ",") {
      at++
      args.push(operand())
      skip()
    }
    if (source[at] !== ")") throw updateSyntax(source.slice(at) || "<EOF>")
    at++
    if (args.length !== 2)
      throw new SyntaxError(
        `Invalid UpdateExpression: Incorrect number of operands for operator or function; operator or function: ${token}, number of operands: ${args.length}`,
      )
    if (token === "if_not_exists" && args[0]?.kind !== "path")
      throw new SyntaxError(
        "Invalid UpdateExpression: Operator or function requires a document path; operator or function: if_not_exists",
      )
    return { kind: "call", fn: token, args: args as [SetOperand, SetOperand] }
  }
  const left = operand()
  skip()
  if (at === source.length) return { left }
  const op = source[at]
  if (op !== "+" && op !== "-") throw updateSyntax(source.slice(at))
  at++
  const right = operand()
  skip()
  if (at !== source.length) throw updateSyntax(source.slice(at))
  return { left, op, right }
}
const MISSING_ATTRIBUTE =
  "The provided expression refers to an attribute that does not exist in the item"
const operandType = (fn: string, value: AttributeValue) =>
  new SyntaxError(
    `Invalid UpdateExpression: Incorrect operand type for operator or function; operator or function: ${fn}, operand type: ${Object.keys(value)[0]}`,
  )
/** Evaluates a SET operand against the item as it was before the update (DynamoDB's rule). */
const evaluateOperand = (
  operand: SetOperand,
  item: Item,
  names: Names,
  values: Values,
): AttributeValue | undefined => {
  if (operand.kind === "value") {
    const value = values[operand.name]
    if (!value)
      throw new SyntaxError(
        `Invalid UpdateExpression: An expression attribute value used in expression is not defined; attribute value: ${operand.name}`,
      )
    return value
  }
  if (operand.kind === "path") return get(item, operand.path, names)
  const [first, second] = operand.args
  if (operand.fn === "if_not_exists")
    return (
      get(item, (first as { path: string }).path, names) ??
      evaluateOperand(second, item, names, values)
    )
  const head = evaluateOperand(first, item, names, values)
  const tail = evaluateOperand(second, item, names, values)
  if (!head || !tail) throw new SyntaxError(MISSING_ATTRIBUTE)
  if (!head.L) throw operandType("list_append", head)
  if (!tail.L) throw operandType("list_append", tail)
  return { L: [...head.L, ...tail.L] }
}
const evaluateSetValue = (value: SetValue, item: Item, names: Names, values: Values) => {
  const left = evaluateOperand(value.left, item, names, values)
  if (!left) throw new SyntaxError(MISSING_ATTRIBUTE)
  if (!value.op || !value.right) return left
  const right = evaluateOperand(value.right, item, names, values)
  if (!right) throw new SyntaxError(MISSING_ATTRIBUTE)
  if (left.N === undefined) throw operandType(value.op, left)
  if (right.N === undefined) throw operandType(value.op, right)
  return { N: (value.op === "+" ? addNumbers : subtractNumbers)(left.N, right.N) }
}
const splitTop = (value: string, separator = ",") => {
  const out: string[] = []
  let depth = 0
  let start = 0
  for (let i = 0; i < value.length; i++) {
    if (value[i] === "(") depth++
    else if (value[i] === ")") depth--
    else if (value.slice(i, i + separator.length) === separator && depth === 0) {
      out.push(value.slice(start, i).trim())
      start = i + separator.length
      i += separator.length - 1
    }
  }
  out.push(value.slice(start).trim())
  return out.filter(Boolean)
}
const OPERAND_TYPE = "An operand in the update expression has an incorrect data type"
const SET_TYPES = ["SS", "NS", "BS"] as const
type SetType = (typeof SET_TYPES)[number]
const setType = (value: AttributeValue | undefined): SetType | undefined =>
  SET_TYPES.find((type) => value?.[type] !== undefined)
/** Set members compare by value: numbers numerically ("1" = "1.0"), strings and blobs exactly. */
const setEntryKey = (type: SetType, entry: string) => (type === "NS" ? plainNumber(entry) : entry)

export class DynamoAPI {
  readonly state: DynamoState
  private readonly sqlite
  private readonly namespace: string
  private readonly now: () => number
  private readonly region: string
  private readonly accountId: string
  /** The items of each table and index, in key order. Made when first read. */
  private readonly orders = new Map<string, CollectionIndex<DynamoItem, Sortable[]>>()
  /** The items of each table with a TTL attribute, soonest to expire first. */
  private readonly expiries = new Map<string, CollectionIndex<DynamoItem, number>>()
  constructor(private readonly options: DynamoAPIOptions = {}) {
    this.sqlite = bootSqlite(options.sqlite)
    this.namespace = options.namespace ?? DYNAMODB_NAMESPACE
    this.now = options.now ?? Date.now
    this.region = options.region ?? "us-east-1"
    this.accountId = options.accountId ?? "000000000000"
    this.state = new DynamoState(this.sqlite, this.namespace)
    this.seed()
  }
  private seed() {
    for (const input of this.options.tables ?? []) {
      const table = this.createTable(
        input.name,
        input.keySchema,
        input.attributeDefinitions ?? [],
        input.globalSecondaryIndexes ?? [],
        input.ttlAttribute,
      )
      for (const item of input.items ?? []) this.store(table, item)
    }
  }
  async reset() {
    clearNamespace(this.sqlite, this.namespace)
    this.seed()
  }
  private response(body: unknown, status = 200) {
    const id = this.state.ids.next("req-", 20)
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/x-amz-json-1.0", "x-amzn-requestid": id },
    })
  }
  private error(type: string, message: string, status = 400) {
    return this.response({ __type: `com.amazonaws.dynamodb.v20120810#${type}`, message }, status)
  }
  private createTable(
    name: string,
    keySchema: KeySchemaElement[],
    definitions: DynamoTable["attributeDefinitions"],
    indexes: DynamoTable["globalSecondaryIndexes"],
    ttlAttribute?: string,
  ) {
    const table: DynamoTable = {
      name,
      arn: `arn:aws:dynamodb:${this.region}:${this.accountId}:table/${name}`,
      id: this.state.ids.next("tbl-", 24),
      createdAt: this.now(),
      keySchema: clone(keySchema),
      attributeDefinitions: clone(definitions),
      globalSecondaryIndexes: clone(indexes),
      ...(ttlAttribute ? { ttlAttribute } : {}),
    }
    this.state.tables.insert(name, table)
    return table
  }
  private table(name: unknown) {
    return typeof name === "string" ? this.state.tables.get(name) : undefined
  }
  private key(table: DynamoTable, item: StoredItem) {
    const key = Object.fromEntries(
      table.keySchema.map(({ AttributeName }) => {
        const value = item[AttributeName]
        return [AttributeName, value?.N === undefined ? value : { N: plainNumber(value.N) }]
      }),
    )
    if (Object.values(key).some((value) => value === undefined))
      throw new TypeError("One of the required keys was not given a value")
    return JSON.stringify(key)
  }
  private keyItem(table: DynamoTable, item: StoredItem): Item {
    return Object.fromEntries(
      table.keySchema.map(({ AttributeName }) => [
        AttributeName,
        clone(item[AttributeName] as AttributeValue),
      ]),
    )
  }
  /** The table key plus, when reading an index, the index key: what AWS returns as a cursor. */
  private lastKey(table: DynamoTable, item: StoredItem, schema: KeySchemaElement[]) {
    const key = this.keyItem(table, item)
    for (const { AttributeName } of schema)
      key[AttributeName] = clone(item[AttributeName] as AttributeValue)
    return key
  }
  /** What the items of a table, or of the index with this schema, are ordered by. */
  private orderedBy(table: DynamoTable, schema: KeySchemaElement[]): string[] {
    // Items that share an index key follow the table's own key.
    return [...new Set([...schema, ...table.keySchema].map(({ AttributeName }) => AttributeName))]
  }
  /**
   * A table's live items in key order; with an index's schema, the items of that index. A GSI is
   * sparse: an item missing any of the index key attributes is not in it.
   */
  private items(table: DynamoTable, schema = table.keySchema) {
    this.expire(table)
    const attributes = this.orderedBy(table, schema)
    const id = JSON.stringify([table.name, attributes])
    let order = this.orders.get(id)
    if (!order) {
      const { name } = table
      order = this.state.items.index({
        key: (row) => (row.table === name ? keyOf(row.value, attributes) : undefined),
        order: compareKeys,
      })
      this.orders.set(id, order)
    }
    return order
  }
  private store(table: DynamoTable, value: Item) {
    const key = this.key(table, value)
    const prior = this.state.items.get(`${table.name}:${key}`)
    this.state.items.insert(`${table.name}:${key}`, {
      table: table.name,
      key,
      value: clone(value),
      updatedAt: this.now(),
    })
    this.emit(table, prior ? "MODIFY" : "INSERT", prior?.value, value)
    return prior?.value
  }
  private delete(table: DynamoTable, keyValue: StoredItem) {
    const key = this.key(table, keyValue)
    const id = `${table.name}:${key}`
    const prior = this.state.items.get(id)
    if (prior) {
      this.state.items.delete(id)
      this.emit(table, "REMOVE", prior.value)
    }
    return prior?.value
  }
  emit(
    table: DynamoTable,
    eventName: "INSERT" | "MODIFY" | "REMOVE",
    oldImage?: Item,
    newImage?: Item,
  ) {
    const image = newImage ?? oldImage ?? {}
    const record = {
      id: this.state.ids.next("str-", 24),
      table: table.name,
      eventName,
      keys: this.keyItem(table, image),
      ...(oldImage ? { oldImage: clone(oldImage) } : {}),
      ...(newImage ? { newImage: clone(newImage) } : {}),
      createdAt: this.now(),
    }
    this.state.streams.insert(record.id, record)
    this.options.onStreamRecord?.(record)
    return record
  }
  private expire(table: DynamoTable) {
    const { name, ttlAttribute } = table
    if (!ttlAttribute) return
    const id = JSON.stringify([name, ttlAttribute])
    let expiries = this.expiries.get(id)
    if (!expiries) {
      expiries = this.state.items.index({
        key: (row) => {
          const expires = row.table === name ? Number(row.value[ttlAttribute]?.N) : Number.NaN
          return Number.isFinite(expires) ? expires : undefined
        },
        order: (left, right) => left - right,
      })
      this.expiries.set(id, expiries)
    }
    const now = Math.floor(this.now() / 1000)
    for (const { key, value } of expiries.all()) {
      if (key > now) return
      this.delete(table, value.value)
    }
  }
  private names(input: Input) {
    return (input.ExpressionAttributeNames ?? {}) as Names
  }
  private values(input: Input) {
    return (input.ExpressionAttributeValues ?? {}) as Values
  }
  private applyUpdate(item: Item, expression: unknown, names: Names, values: Values) {
    if (typeof expression !== "string") throw new SyntaxError("UpdateExpression is required")
    // Every operand reads the item as it was before the update, not after earlier actions.
    const original = clone(item)
    const clauses = [...expression.matchAll(/(?:^|\s)(SET|ADD|REMOVE|DELETE)\s+/gi)]
    for (let index = 0; index < clauses.length; index++) {
      const clause = clauses[index] as RegExpMatchArray
      const kind = (clause[1] as string).toUpperCase()
      const start = (clause.index as number) + clause[0].length
      const end =
        index + 1 < clauses.length ? (clauses[index + 1]?.index as number) : expression.length
      const body = expression.slice(start, end).trim()
      if (kind === "SET") {
        const assignments = splitTop(body).map((assignment) => {
          const split = assignment.indexOf("=")
          if (split < 0) throw updateSyntax(assignment)
          const value = parseSetValue(assignment.slice(split + 1))
          return { path: assignment.slice(0, split).trim(), value }
        })
        for (const { path, value } of assignments)
          set(item, path, evaluateSetValue(value, original, names, values), names)
      } else if (kind === "ADD")
        for (const addition of splitTop(body)) {
          const [path, token] = addition.split(/\s+/)
          const value = values[token as string]
          const prior = get(item, path as string, names)
          if (value?.N !== undefined) {
            if (prior && prior.N === undefined) throw new SyntaxError(OPERAND_TYPE)
            set(item, path as string, { N: addNumbers(prior?.N ?? "0", value.N) }, names)
            continue
          }
          const type = setType(value)
          if (!type) throw new SyntaxError(`${OPERAND_TYPE}; ADD supports numbers and sets`)
          if (prior && prior[type] === undefined) throw new SyntaxError(OPERAND_TYPE)
          const merged = [...(prior?.[type] ?? [])]
          const seen = new Set(merged.map((entry) => setEntryKey(type, entry)))
          for (const entry of value?.[type] ?? [])
            if (!seen.has(setEntryKey(type, entry))) {
              seen.add(setEntryKey(type, entry))
              merged.push(entry)
            }
          set(item, path as string, { [type]: merged }, names)
        }
      else if (kind === "REMOVE") for (const path of splitTop(body)) remove(item, path, names)
      else if (kind === "DELETE")
        for (const deletion of splitTop(body)) {
          const [path, token] = deletion.split(/\s+/)
          const value = values[token as string]
          const prior = get(item, path as string, names)
          const type = setType(value)
          if (!type) throw new SyntaxError(`${OPERAND_TYPE}; DELETE supports only sets`)
          if (!prior) continue
          if (prior[type] === undefined) throw new SyntaxError(OPERAND_TYPE)
          const dropped = new Set(value?.[type]?.map((entry) => setEntryKey(type, entry)))
          const kept = prior[type]?.filter((entry) => !dropped.has(setEntryKey(type, entry))) ?? []
          // DynamoDB has no empty sets: deleting the last element removes the attribute.
          if (kept.length > 0) set(item, path as string, { [type]: kept }, names)
          else remove(item, path as string, names)
        }
    }
  }
  /**
   * Where an ExclusiveStartKey stands in the order. It names a place, not an item: the item may
   * have been deleted since the page that ended with it.
   */
  private startOf(table: DynamoTable, key: Item, schema: KeySchemaElement[]): Sortable[] {
    const stored = this.state.items.get(`${table.name}:${this.key(table, key)}`)
    const start = keyOf({ ...stored?.value, ...key }, this.orderedBy(table, schema))
    if (!start) throw new TypeError("The provided starting key is invalid")
    return start
  }
  private readPage(table: DynamoTable, input: Input, query: boolean) {
    const names = this.names(input)
    const values = this.values(input)
    const index =
      typeof input.IndexName === "string"
        ? table.globalSecondaryIndexes.find((value) => value.IndexName === input.IndexName)
        : undefined
    const schema = index?.KeySchema ?? table.keySchema
    const { holds, partition } = compileKeyCondition(
      query ? input.KeyConditionExpression : "",
      names,
      values,
      schema[0]?.AttributeName,
    )
    const filter = compileCondition("FilterExpression", input.FilterExpression, names, values)
    const project = compileProjection(input.ProjectionExpression, names)
    const items = this.items(table, schema)
    const rows =
      partition === undefined
        ? items.all()
        : items.matching(([first]) => comparePart(first as Sortable, partition))
    const backwards = query && input.ScanIndexForward === false
    let at = backwards ? rows.length - 1 : 0
    if (input.ExclusiveStartKey && typeof input.ExclusiveStartKey === "object") {
      const start = this.startOf(table, input.ExclusiveStartKey as Item, schema)
      at = backwards
        ? firstWhere(rows, ({ key }) => compareKeys(key, start) >= 0) - 1
        : firstWhere(rows, ({ key }) => compareKeys(key, start) > 0)
    }
    const limit = input.Limit === undefined ? Number.POSITIVE_INFINITY : Number(input.Limit)
    const evaluated: StoredItem[] = []
    let more = false
    for (; at >= 0 && at < rows.length && !more; at += backwards ? -1 : 1) {
      const item = rows[at]?.value.value as StoredItem
      if (!holds(item)) continue
      if (evaluated.length < limit) evaluated.push(item)
      else more = true
    }
    const last = more ? evaluated.at(-1) : undefined
    const filtered = evaluated.filter(filter)
    return {
      Items: filtered.map(project),
      Count: filtered.length,
      ScannedCount: evaluated.length,
      ...(last ? { LastEvaluatedKey: this.lastKey(table, last, schema) } : {}),
    }
  }
  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST")
      return this.error("ValidationException", "Only POST is supported")
    const operation = (request.headers.get("x-amz-target") ?? "").split(".").at(-1) ?? ""
    const input = (await request.json().catch(() => ({}))) as Input
    try {
      if (operation === "CreateTable") {
        const name = String(input.TableName ?? "")
        if (!name) return this.error("ValidationException", "TableName is required")
        if (this.table(name)) return this.error("ResourceInUseException", "Table already exists")
        const table = this.createTable(
          name,
          (input.KeySchema as KeySchemaElement[]) ?? [],
          (input.AttributeDefinitions as DynamoTable["attributeDefinitions"]) ?? [],
          (input.GlobalSecondaryIndexes as DynamoTable["globalSecondaryIndexes"]) ?? [],
        )
        return this.response({ TableDescription: this.describe(table) })
      }
      if (operation === "DescribeTable") {
        const table = this.table(input.TableName)
        return table
          ? this.response({ Table: this.describe(table) })
          : this.error("ResourceNotFoundException", "Requested resource not found")
      }
      const table = this.table(input.TableName)
      if (
        !table &&
        !["BatchGetItem", "BatchWriteItem", "TransactGetItems", "TransactWriteItems"].includes(
          operation,
        )
      )
        return this.error("ResourceNotFoundException", "Requested resource not found")
      if (operation === "GetItem") {
        this.expire(table as DynamoTable)
        const row = this.state.items.get(
          `${table?.name}:${this.key(table as DynamoTable, input.Key as Item)}`,
        )
        const project = compileProjection(input.ProjectionExpression, this.names(input))
        return this.response(row ? { Item: project(row.value) } : {})
      }
      if (operation === "PutItem") {
        const item = input.Item as Item
        const key = this.key(table as DynamoTable, item)
        const prior = this.state.items.get(`${table?.name}:${key}`)?.value
        if (!condition(input.ConditionExpression, prior, this.names(input), this.values(input)))
          return this.error("ConditionalCheckFailedException", "The conditional request failed")
        this.store(table as DynamoTable, item)
        return this.response(input.ReturnValues === "ALL_OLD" && prior ? { Attributes: prior } : {})
      }
      if (operation === "DeleteItem") {
        const key = input.Key as Item
        const prior = this.state.items.get(
          `${table?.name}:${this.key(table as DynamoTable, key)}`,
        )?.value
        if (!condition(input.ConditionExpression, prior, this.names(input), this.values(input)))
          return this.error("ConditionalCheckFailedException", "The conditional request failed")
        const deleted = this.delete(table as DynamoTable, key)
        return this.response(
          input.ReturnValues === "ALL_OLD" && deleted ? { Attributes: deleted } : {},
        )
      }
      if (operation === "UpdateItem") {
        const key = input.Key as Item
        const id = `${table?.name}:${this.key(table as DynamoTable, key)}`
        const prior = this.state.items.get(id)?.value
        if (!condition(input.ConditionExpression, prior, this.names(input), this.values(input)))
          return this.error("ConditionalCheckFailedException", "The conditional request failed")
        const next = clone(prior ?? key)
        this.applyUpdate(next, input.UpdateExpression, this.names(input), this.values(input))
        this.store(table as DynamoTable, next)
        return this.response(
          input.ReturnValues === "ALL_NEW"
            ? { Attributes: next }
            : input.ReturnValues === "ALL_OLD" && prior
              ? { Attributes: prior }
              : {},
        )
      }
      if (operation === "Query")
        return this.response(this.readPage(table as DynamoTable, input, true))
      if (operation === "Scan")
        return this.response(this.readPage(table as DynamoTable, input, false))
      if (operation === "BatchGetItem") return this.batchGet(input)
      if (operation === "BatchWriteItem") return this.batchWrite(input)
      if (operation === "TransactGetItems") return this.transactGet(input)
      if (operation === "TransactWriteItems") return this.transactWrite(input)
      return this.error("ValidationException", `Unknown operation ${operation}`)
    } catch (error) {
      return this.error(
        "ValidationException",
        error instanceof Error ? error.message : "Invalid request",
      )
    }
  }
  private describe(table: DynamoTable) {
    return {
      TableName: table.name,
      TableArn: table.arn,
      TableId: table.id,
      TableStatus: "ACTIVE",
      CreationDateTime: table.createdAt / 1000,
      ItemCount: this.items(table).all().length,
      TableSizeBytes: 0,
      KeySchema: table.keySchema,
      AttributeDefinitions: table.attributeDefinitions,
      GlobalSecondaryIndexes: table.globalSecondaryIndexes.map((index) => ({
        ...index,
        IndexArn: `${table.arn}/index/${index.IndexName}`,
        IndexStatus: "ACTIVE",
        ItemCount: this.items(table, index.KeySchema).all().length,
        IndexSizeBytes: 0,
      })),
    }
  }
  private batchGet(input: Input) {
    const responses: Record<string, StoredItem[]> = {}
    for (const [name, request] of Object.entries(
      (input.RequestItems as Record<string, Input>) ?? {},
    )) {
      const table = this.table(name)
      if (!table) return this.error("ResourceNotFoundException", "Requested resource not found")
      this.expire(table)
      const project = compileProjection(request.ProjectionExpression, this.names(request))
      responses[name] = ((request.Keys as Item[]) ?? []).flatMap((key) => {
        const row = this.state.items.get(`${name}:${this.key(table, key)}`)
        return row ? [project(row.value)] : []
      })
    }
    return this.response({ Responses: responses, UnprocessedKeys: {} })
  }
  private batchWrite(input: Input) {
    for (const [name, requests] of Object.entries(
      (input.RequestItems as Record<string, Input[]>) ?? {},
    )) {
      const table = this.table(name)
      if (!table) return this.error("ResourceNotFoundException", "Requested resource not found")
      for (const request of requests) {
        if (request.PutRequest) this.store(table, (request.PutRequest as Input).Item as Item)
        if (request.DeleteRequest) this.delete(table, (request.DeleteRequest as Input).Key as Item)
      }
    }
    return this.response({ UnprocessedItems: {} })
  }
  private transactGet(input: Input) {
    const responses: { Item?: StoredItem }[] = []
    for (const request of (input.TransactItems as Input[]) ?? []) {
      const getInput = request.Get as Input
      const table = this.table(getInput.TableName)
      if (!table) return this.error("ResourceNotFoundException", "Requested resource not found")
      this.expire(table)
      const row = this.state.items.get(`${table.name}:${this.key(table, getInput.Key as Item)}`)
      const project = compileProjection(getInput.ProjectionExpression, this.names(getInput))
      responses.push(row ? { Item: project(row.value) } : {})
    }
    return this.response({ Responses: responses })
  }
  private transactWrite(input: Input) {
    const actions = (input.TransactItems as Input[]) ?? []
    const targeted = new Set<string>()
    // One reason per action, in request order: "None" when its condition held.
    const reasons: { Code: string; Message?: string; Item?: Item }[] = []
    for (const action of actions) {
      const request = (action.Put ??
        action.Update ??
        action.Delete ??
        action.ConditionCheck) as Input
      const table = this.table(request.TableName)
      if (!table) return this.error("ResourceNotFoundException", "Requested resource not found")
      const keyItem = (request.Item ?? request.Key) as Item
      const id = `${table.name}:${this.key(table, keyItem)}`
      if (targeted.has(id))
        return this.error(
          "ValidationException",
          "Transaction request cannot include multiple operations on one item",
        )
      targeted.add(id)
      const prior = this.state.items.get(id)?.value
      if (condition(request.ConditionExpression, prior, this.names(request), this.values(request)))
        reasons.push({ Code: "None" })
      else
        reasons.push({
          Code: "ConditionalCheckFailed",
          Message: "The conditional request failed",
          ...(request.ReturnValuesOnConditionCheckFailure === "ALL_OLD" && prior
            ? { Item: clone(prior) }
            : {}),
        })
    }
    if (reasons.some((reason) => reason.Code !== "None"))
      return this.response(
        {
          __type: "com.amazonaws.dynamodb.v20120810#TransactionCanceledException",
          message: `Transaction cancelled, please refer cancellation reasons for specific reasons [${reasons.map((reason) => reason.Code).join(", ")}]`,
          CancellationReasons: reasons,
        },
        400,
      )
    for (const action of actions) {
      if (action.Put) {
        const request = action.Put as Input
        this.store(this.table(request.TableName) as DynamoTable, request.Item as Item)
      } else if (action.Delete) {
        const request = action.Delete as Input
        this.delete(this.table(request.TableName) as DynamoTable, request.Key as Item)
      } else if (action.Update) {
        const request = action.Update as Input
        const table = this.table(request.TableName) as DynamoTable
        const id = `${table.name}:${this.key(table, request.Key as Item)}`
        const next = clone(this.state.items.get(id)?.value ?? (request.Key as Item))
        this.applyUpdate(next, request.UpdateExpression, this.names(request), this.values(request))
        this.store(table, next)
      }
    }
    return this.response({})
  }
}
