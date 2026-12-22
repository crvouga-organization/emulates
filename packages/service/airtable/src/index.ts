import { type FetchAPI, requestBaseUrl } from "@crvouga/emulates-core"
import {
  type APIOptions,
  annotateResponse,
  basicAuth,
  bearerToken,
  bodyIssues,
  bootSqlite,
  Collection,
  createService,
  defineOperations,
  IdSequence,
  jsonRes,
  type OperationContext,
  type Service,
} from "@crvouga/emulates-service"
import type { Hono } from "hono"
import { compileFormula, FormulaError } from "./formula.js"
import { document, type SupportedOperationId } from "./generated/openapi.js"

export type { OperationId, SupportedOperationId } from "./generated/openapi.js"
export { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
export type { AirtableRuntime, AirtableRuntimeOptions } from "./runtime.js"
export { AIRTABLE_PRESETS, createRuntime } from "./runtime.js"
export const AIRTABLE_NAMESPACE = "airtable"
export type Field = {
  id: string
  name: string
  type: string
  options?: Record<string, unknown>
  description?: string
}
export type Table = {
  id: string
  baseId: string
  name: string
  primaryFieldId: string
  fields: Field[]
  views: Record<string, unknown>[]
}
export type Base = {
  id: string
  name: string
  permissionLevel: "read" | "comment" | "edit" | "create"
}
export type Grant = {
  token: string
  refreshToken: string
  clientId: string
  userId: string
  email?: string
  scopes: string[]
  baseIds: string[]
  expiresAt: number
  refreshExpiresAt: number
}
export type Client = { id: string; secret?: string }
export type OAuthCode = {
  code: string
  clientId: string
  userId: string
  email?: string
  scopes: string[]
  baseIds: string[]
  redirectUri: string
  challenge: string
  expiresAt: number
}
export type StoredRecord = {
  id: string
  tableId: string
  fields: Record<string, unknown>
  createdTime: string
}
export type AirtableAPIOptions = APIOptions & {
  bases?: Base[]
  tables?: Table[]
  grants?: Grant[]
  clients?: Client[]
  codes?: OAuthCode[]
  records?: StoredRecord[]
  pageSize?: number
}
const err = (status: number, type: string, message: string) =>
  jsonRes(status, { error: { type, message } })
const denied = () =>
  err(
    403,
    "INVALID_PERMISSIONS_OR_MODEL_NOT_FOUND",
    "Invalid permissions, or the requested model was not found.",
  )
const notFound = () => err(404, "NOT_FOUND", "Not found")
const invalidRequest = () => err(422, "INVALID_REQUEST_UNKNOWN", "Invalid request")
const maxAttachmentBytes = 5_000_000
const attachmentPath = "/__airtable/attachments"
type AttachmentFile = { contentType: string; file: string }

const oauthError = (error: string) =>
  jsonRes(error === "invalid_client" ? 401 : 400, {
    error,
    error_description: error.replaceAll("_", " "),
  })
const object = (v: unknown): v is Record<string, unknown> =>
  !!v && typeof v === "object" && !Array.isArray(v)
const textTypes = new Set([
  "singleLineText",
  "multilineText",
  "richText",
  "email",
  "url",
  "phoneNumber",
])
const numberTypes = new Set(["number", "percent", "currency", "duration", "rating"])
const supportedTypes = new Set([
  ...textTypes,
  ...numberTypes,
  "checkbox",
  "date",
  "dateTime",
  "singleSelect",
  "multipleSelects",
])

export class AirtableAPI implements FetchAPI {
  readonly app: Hono
  readonly grants: Collection<Grant>
  readonly clients: Collection<Client>
  readonly codes: Collection<OAuthCode>
  readonly bases: Collection<Base>
  readonly tables: Collection<Table>
  readonly records: Collection<StoredRecord>
  private readonly attachments: Collection<AttachmentFile>
  private readonly sqlite: ReturnType<typeof bootSqlite>
  private readonly initialized: Collection<{ value: boolean }>
  private readonly ids: IdSequence
  private readonly service: Service
  private readonly now: () => number
  private readonly pageSize: number
  private readonly fixtures: Required<
    Pick<AirtableAPIOptions, "grants" | "clients" | "codes" | "bases" | "tables" | "records">
  >
  constructor(
    private readonly options: AirtableAPIOptions = {},
    private readonly namespacePath = "",
  ) {
    const sqlite = bootSqlite(options.sqlite),
      namespace = options.namespace ?? AIRTABLE_NAMESPACE
    this.sqlite = sqlite
    this.now = options.now ?? Date.now
    this.ids = new IdSequence(sqlite, namespace)
    this.grants = new Collection(sqlite, namespace, "grants")
    this.clients = new Collection(sqlite, namespace, "clients")
    this.codes = new Collection(sqlite, namespace, "codes")
    this.bases = new Collection(sqlite, namespace, "bases")
    this.tables = new Collection(sqlite, namespace, "tables")
    this.records = new Collection(sqlite, namespace, "records")
    this.attachments = new Collection(sqlite, namespace, "attachments")
    this.initialized = new Collection(sqlite, namespace, "initialized")
    this.pageSize = options.pageSize ?? 1000
    if (!Number.isInteger(this.pageSize) || this.pageSize < 1)
      throw new Error("pageSize must be positive")
    this.fixtures = structuredClone({
      grants: options.grants ?? [
        {
          token: "mock_airtable_token",
          refreshToken: "mock_airtable_refresh",
          clientId: "mock_client",
          userId: "usrSynthetic",
          email: "synthetic@example.invalid",
          scopes: [
            "schema.bases:read",
            "schema.bases:write",
            "data.records:read",
            "data.records:write",
            "user.email:read",
          ],
          baseIds: ["appMockBase"],
          expiresAt: 4102444800000,
          refreshExpiresAt: 4102444800000,
        },
      ],
      clients: options.clients ?? [{ id: "mock_client", secret: "mock_client_secret" }],
      codes: options.codes ?? [],
      records: options.records ?? [],
      bases: options.bases ?? [
        { id: "appMockBase", name: "Synthetic forms", permissionLevel: "create" },
      ],
      tables: options.tables ?? [
        {
          id: "tblMockTable",
          baseId: "appMockBase",
          name: "Submissions",
          primaryFieldId: "fldMockName",
          fields: [
            { id: "fldMockName", name: "Name", type: "singleLineText" },
            { id: "fldMockAttachments", name: "Attachments", type: "multipleAttachments" },
          ],
          views: [],
        },
      ],
    })
    this.seed()
    this.service = createService({
      document,
      sqlite,
      namespace,
      now: this.now,
      notFound,
      onError: (error) => {
        throw error
      },
      handlers: defineOperations<SupportedOperationId>({
        OAuthToken: (c) => this.exchange(c),
        Whoami: (c) => this.whoami(c),
        ListBases: (c) => this.listBases(c),
        ListTables: (c) => this.listTables(c),
        CreateField: (c) => this.createField(c),
        CreateRecords: (c) => this.createRecords(c),
        UpdateRecords: (c) => this.updateRecords(c),
        ListRecords: (c) => this.listRecords(c),
        GetRecord: (c) => this.getRecord(c),
        UpdateRecord: (c) => this.updateRecord(c),
        UploadAttachment: (c) => this.uploadAttachment(c),
        DownloadAttachment: (c) => this.downloadAttachment(c),
      }),
    })
    this.app = this.service.app
  }
  private seed() {
    if (this.initialized.has("seed")) return
    for (const g of this.fixtures.grants) this.grants.insert(g.token, g)
    for (const c of this.fixtures.clients) this.clients.insert(c.id, c)
    for (const c of this.fixtures.codes) this.codes.insert(c.code, c)
    for (const b of this.fixtures.bases) this.bases.insert(b.id, b)
    for (const t of this.fixtures.tables) this.tables.insert(t.id, t)
    for (const r of this.fixtures.records) this.records.insert(r.id, r)
    this.initialized.insert("seed", { value: true })
  }
  async fetch(r: Request): Promise<Response> {
    // OAuth rejects duplicate flat parameters; the shared bracket-form decoder
    // intentionally keeps only the last value, so inspect pairs before dispatch.
    if (
      r.method === "POST" &&
      new URL(r.url).pathname === "/oauth2/v1/token" &&
      r.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ===
        "application/x-www-form-urlencoded"
    ) {
      const pairs = new URLSearchParams(await r.clone().text())
      const names = new Set<string>()
      for (const name of pairs.keys()) {
        if (names.has(name)) return oauthError("invalid_request")
        names.add(name)
      }
    }
    return this.service.fetch(r)
  }
  async reset() {
    await this.service.reset()
    this.seed()
  }
  private grant(c: OperationContext): Grant | Response {
    const g = this.grants.get(bearerToken(c.request) ?? "")
    return !g || g.expiresAt <= this.now()
      ? err(401, "AUTHENTICATION_REQUIRED", "Authentication required")
      : g
  }
  private access(c: OperationContext, scope: string): { grant: Grant; base: Base } | Response {
    const g = this.grant(c)
    if (g instanceof Response) return g
    const base = this.bases.get(String(c.params.baseId))
    const legacyDefaultRead =
      !this.options.grants &&
      g.token === "mock_airtable_token" &&
      g.userId === "usrSynthetic" &&
      scope === "data.records:read" &&
      g.scopes.includes("data.records:write")
    if (!base || !g.baseIds.includes(base.id) || (!g.scopes.includes(scope) && !legacyDefaultRead))
      return denied()
    if (scope === "schema.bases:write" && base.permissionLevel !== "create") return denied()
    if (scope === "data.records:write" && !["edit", "create"].includes(base.permissionLevel))
      return denied()
    return { grant: g, base }
  }
  private whoami(c: OperationContext) {
    const g = this.grant(c)
    if (g instanceof Response) return g
    return jsonRes(200, {
      id: g.userId,
      scopes: g.scopes,
      ...(g.scopes.includes("user.email:read") && g.email ? { email: g.email } : {}),
    })
  }
  private listBases(c: OperationContext) {
    const g = this.grant(c)
    if (g instanceof Response) return g
    if (!g.scopes.includes("schema.bases:read")) return denied()
    const rows = this.bases
      .list({ order: "oldest" })
      .map((r) => r.value)
      .filter((b) => g.baseIds.includes(b.id))
    const cursor = new URL(c.request.url).searchParams.get("offset"),
      offset = cursor ? rows.findIndex((b) => b.id === cursor) + 1 : 0
    if (cursor && offset === 0) return err(422, "INVALID_OFFSET_VALUE", "Invalid offset")
    const page = rows.slice(offset, offset + this.pageSize)
    return jsonRes(200, {
      bases: page,
      ...(offset + page.length < rows.length ? { offset: page.at(-1)?.id } : {}),
    })
  }
  private listTables(c: OperationContext) {
    const a = this.access(c, "schema.bases:read")
    if (a instanceof Response) return a
    return jsonRes(200, {
      tables: this.tables
        .list({ order: "oldest" })
        .map((r) => r.value)
        .filter((t) => t.baseId === a.base.id)
        .map(({ baseId, ...table }) => table),
    })
  }
  private table(baseId: string, id: string) {
    return this.tables
      .list({ order: "oldest" })
      .map((r) => r.value)
      .find((t) => t.baseId === baseId && (t.id === id || t.name === id))
  }
  private createField(c: OperationContext) {
    const a = this.access(c, "schema.bases:write")
    if (a instanceof Response) return a
    const table = this.table(a.base.id, String(c.params.tableId))
    if (!table) return denied()
    const b = c.body.kind === "json" ? c.body.value : null
    if (
      !object(b) ||
      bodyIssues(c).length ||
      typeof b.name !== "string" ||
      !b.name.trim() ||
      typeof b.type !== "string" ||
      !supportedTypes.has(b.type)
    )
      return err(422, "INVALID_REQUEST_UNKNOWN", "Invalid or unsupported field configuration")
    if (table.fields.some((f) => f.name === b.name))
      return err(422, "DUPLICATE_FIELD_NAME", "Duplicate field name")
    const options = object(b.options) ? b.options : undefined
    if (
      ["singleSelect", "multipleSelects"].includes(b.type) &&
      (!Array.isArray(options?.choices) ||
        !options.choices.every((v) => object(v) && typeof v.name === "string"))
    )
      return err(422, "INVALID_REQUEST_UNKNOWN", "Invalid choices")
    if (
      ["number", "percent", "currency"].includes(b.type) &&
      (!options ||
        !Number.isInteger(options.precision) ||
        Number(options.precision) < 0 ||
        Number(options.precision) > 8)
    )
      return err(422, "INVALID_REQUEST_UNKNOWN", "Invalid precision")
    if (
      b.type === "checkbox" &&
      (!options || typeof options.icon !== "string" || typeof options.color !== "string")
    )
      return err(422, "INVALID_REQUEST_UNKNOWN", "Invalid checkbox options")
    const field: Field = {
      id: this.ids.next("fld"),
      name: b.name,
      type: b.type,
      ...(options ? { options } : {}),
      ...(typeof b.description === "string" ? { description: b.description } : {}),
    }
    this.tables.update(table.id, { ...table, fields: [...table.fields, field] })
    return annotateResponse(jsonRes(200, field), { ids: { field: field.id, table: table.id } })
  }
  private addPendingChoice(
    pendingChoices: Map<string, Set<string>>,
    fieldId: string,
    choice: string,
  ) {
    let set = pendingChoices.get(fieldId)
    if (!set) {
      set = new Set()
      pendingChoices.set(fieldId, set)
    }
    set.add(choice)
  }
  private applyPendingChoices(table: Table, pendingChoices: Map<string, Set<string>>): Table {
    if (pendingChoices.size === 0) return table
    let changed = false
    const fields = table.fields.map((field) => {
      const additions = pendingChoices.get(field.id)
      if (!additions || additions.size === 0) return field
      const existing = Array.isArray(field.options?.choices) ? [...field.options.choices] : []
      const names = new Set(
        existing
          .filter((c): c is Record<string, unknown> => object(c) && typeof c.name === "string")
          .map((c) => c.name as string),
      )
      for (const name of additions) {
        if (!names.has(name)) {
          existing.push({ id: this.ids.next("sel"), name })
          names.add(name)
          changed = true
        }
      }
      return { ...field, options: { ...(field.options ?? {}), choices: existing } }
    })
    if (!changed) return table
    const updated = { ...table, fields }
    this.tables.update(table.id, updated)
    return updated
  }
  private coerceValue(
    table: Table,
    field: Field,
    value: unknown,
    typecast: boolean,
    pendingChoices: Map<string, Set<string>>,
  ): { ok: true; value: unknown } | { ok: false } {
    if (value === null) return { ok: true, value: null }
    if (textTypes.has(field.type)) {
      if (typeof value === "string") return { ok: true, value }
      if (
        typecast &&
        ((typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean")
      )
        return { ok: true, value: String(value) }
      return { ok: false }
    }
    if (numberTypes.has(field.type)) {
      if (typeof value === "number" && Number.isFinite(value)) return { ok: true, value }
      if (typecast && typeof value === "string") {
        const trimmed = value.trim()
        if (!trimmed) return { ok: true, value: null }
        if (field.type === "percent" && trimmed.endsWith("%")) {
          const raw = trimmed.slice(0, -1).trim().replaceAll(",", "")
          const num = Number(raw)
          return raw !== "" && Number.isFinite(num) ? { ok: true, value: num / 100 } : { ok: false }
        }
        const stripped = field.type === "currency" ? trimmed.replace(/^[$€£¥]\s*/, "") : trimmed
        const cleaned = stripped.replaceAll(",", "")
        const num = Number(cleaned)
        return cleaned !== "" && Number.isFinite(num) ? { ok: true, value: num } : { ok: false }
      }
      return { ok: false }
    }
    if (field.type === "checkbox") {
      if (typeof value === "boolean") return { ok: true, value }
      if (typecast) {
        if (typeof value === "number" && (value === 0 || value === 1))
          return { ok: true, value: value === 1 }
        if (typeof value === "string") {
          const lower = value.trim().toLowerCase()
          if (lower === "true" || lower === "1" || lower === "yes") return { ok: true, value: true }
          if (lower === "false" || lower === "0" || lower === "no" || lower === "")
            return { ok: true, value: false }
        }
      }
      return { ok: false }
    }
    if (field.type === "date" || field.type === "dateTime") {
      if (typeof value === "string") {
        if (typecast && value.trim() === "") return { ok: true, value: null }
        return Number.isFinite(Date.parse(value)) ? { ok: true, value } : { ok: false }
      }
      if (typecast && typeof value === "number" && Number.isFinite(value)) {
        const iso = new Date(value).toISOString()
        return { ok: true, value: field.type === "date" ? iso.slice(0, 10) : iso }
      }
      return { ok: false }
    }
    if (field.type === "multipleRecordLinks") {
      const linkedTableId = field.options?.linkedTableId
      const linkedTable =
        typeof linkedTableId === "string" ? this.tables.get(linkedTableId) : undefined
      if (linkedTable?.baseId !== table.baseId) return { ok: false }
      if (!typecast) {
        return Array.isArray(value) &&
          value.every(
            (id) => typeof id === "string" && this.records.get(id)?.tableId === linkedTableId,
          )
          ? { ok: true, value }
          : { ok: false }
      }
      if (value === "") return { ok: true, value: [] }
      const rawItems = typeof value === "string" ? [value] : Array.isArray(value) ? value : null
      if (!rawItems) return { ok: false }
      const primaryField = linkedTable.fields.find((f) => f.id === linkedTable.primaryFieldId)
      const linkedRows = this.records
        .list({ order: "oldest" })
        .map((r) => r.value)
        .filter((r) => r.tableId === linkedTableId)
      const resolved: string[] = []
      for (const item of rawItems) {
        if (typeof item !== "string") return { ok: false }
        if (this.records.get(item)?.tableId === linkedTableId) {
          resolved.push(item)
          continue
        }
        const matched = primaryField
          ? linkedRows.find((r) => {
              const cell = r.fields[primaryField.name]
              return cell !== undefined && cell !== null && String(cell) === item
            })
          : undefined
        if (!matched) return { ok: false }
        resolved.push(matched.id)
      }
      return { ok: true, value: resolved }
    }
    const choices = Array.isArray(field.options?.choices) ? field.options.choices : []
    const hasChoice = (v: string) =>
      choices.some((c) => object(c) && c.name === v) ||
      pendingChoices.get(field.id)?.has(v) === true
    if (field.type === "singleSelect") {
      if (typeof value !== "string") return { ok: false }
      if (typecast && value === "") return { ok: true, value: null }
      if (hasChoice(value)) return { ok: true, value }
      if (typecast) {
        this.addPendingChoice(pendingChoices, field.id, value)
        return { ok: true, value }
      }
      return { ok: false }
    }
    if (field.type === "multipleSelects") {
      if (!typecast) {
        return Array.isArray(value) && value.every((v) => typeof v === "string" && hasChoice(v))
          ? { ok: true, value }
          : { ok: false }
      }
      const items =
        typeof value === "string"
          ? value
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          : Array.isArray(value)
            ? value
            : null
      if (!items) return { ok: false }
      const result: string[] = []
      for (const item of items) {
        if (typeof item !== "string") return { ok: false }
        if (!item) continue
        if (!hasChoice(item)) this.addPendingChoice(pendingChoices, field.id, item)
        result.push(item)
      }
      return { ok: true, value: result }
    }
    return { ok: false }
  }
  private recordTable(c: OperationContext, scope: "data.records:read" | "data.records:write") {
    const a = this.access(c, scope)
    if (a instanceof Response) return a
    return this.table(a.base.id, String(c.params.tableId)) ?? denied()
  }
  private recordFields(
    table: Table,
    input: unknown,
    existing: Record<string, unknown> = {},
    typecast = false,
    pendingChoices: Map<string, Set<string>> = new Map(),
  ) {
    if (!object(input)) return err(422, "INVALID_REQUEST_UNKNOWN", "Invalid record fields")
    const fields = new Map(Object.entries(existing))
    for (const [key, rawValue] of Object.entries(input)) {
      const field = table.fields.find((f) => f.name === key || f.id === key)
      if (!field) return err(422, "UNKNOWN_FIELD_NAME", `Unknown field name: ${key}`)
      const coerced = this.coerceValue(table, field, rawValue, typecast, pendingChoices)
      if (!coerced.ok)
        return err(422, "INVALID_VALUE_FOR_COLUMN", `Invalid value for ${field.name}`)
      const value = coerced.value
      // Empty cells are omitted in Airtable's response.
      if (
        value === null ||
        value === "" ||
        value === false ||
        (Array.isArray(value) && !value.length)
      )
        fields.delete(field.name)
      else fields.set(field.name, value)
    }
    return Object.fromEntries(fields)
  }
  private recordBody(table: Table, record: StoredRecord, byId: boolean) {
    const { id, createdTime, fields } = record
    return {
      id,
      createdTime,
      fields: byId
        ? Object.fromEntries(
            Object.entries(fields).map(([name, value]) => [
              table.fields.find((f) => f.name === name)?.id ?? name,
              value,
            ]),
          )
        : fields,
    }
  }
  private listRecords(c: OperationContext) {
    const table = this.recordTable(c, "data.records:read")
    if (table instanceof Response) return table
    const query = new URL(c.request.url).searchParams
    const byId = query.get("returnFieldsByFieldId") === "true"
    const pageSize = Number(query.get("pageSize") ?? 100)
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) return invalidRequest()
    let rows = this.records
      .list({ order: "oldest" })
      .map((r) => r.value)
      .filter((r) => r.tableId === table.id)
    const formula = query.get("filterByFormula")
    if (formula !== null) {
      try {
        const predicate = compileFormula(
          formula,
          table.fields.map((f) => f.name),
        )
        rows = rows.filter((r) => predicate(r))
      } catch (error) {
        if (error instanceof FormulaError)
          return err(422, "INVALID_FILTER_BY_FORMULA", error.message)
        throw error
      }
    }
    const cursor = query.get("offset")
    const start = cursor === null ? 0 : rows.findIndex((r) => r.id === cursor) + 1
    if (cursor !== null && start === 0) return err(422, "INVALID_OFFSET_VALUE", "Invalid offset")
    const page = rows.slice(start, start + pageSize)
    return jsonRes(200, {
      records: page.map((r) => this.recordBody(table, r, byId)),
      ...(start + page.length < rows.length ? { offset: page.at(-1)?.id } : {}),
    })
  }
  private getRecord(c: OperationContext) {
    const table = this.recordTable(c, "data.records:read")
    if (table instanceof Response) return table
    const record = this.records.get(String(c.params.recordId))
    if (!record || record.tableId !== table.id) return notFound()
    const byId = new URL(c.request.url).searchParams.get("returnFieldsByFieldId") === "true"
    return jsonRes(200, this.recordBody(table, record, byId))
  }
  private updateRecord(c: OperationContext) {
    const table = this.recordTable(c, "data.records:write")
    if (table instanceof Response) return table
    const record = this.records.get(String(c.params.recordId))
    if (!record || record.tableId !== table.id) return notFound()
    const body = c.body.kind === "json" ? c.body.value : null
    if (!object(body) || bodyIssues(c).length) return invalidRequest()
    const pendingChoices = new Map<string, Set<string>>()
    const fields = this.recordFields(
      table,
      body.fields,
      record.fields,
      body.typecast === true,
      pendingChoices,
    )
    if (fields instanceof Response) return fields
    const updated = { ...record, fields }
    const nextTable = this.sqlite.transaction(() => {
      const resolvedTable = this.applyPendingChoices(table, pendingChoices)
      this.records.update(record.id, updated)
      return resolvedTable
    })
    return jsonRes(200, this.recordBody(nextTable, updated, body.returnFieldsByFieldId === true))
  }
  private updateRecords(c: OperationContext) {
    const table = this.recordTable(c, "data.records:write")
    if (table instanceof Response) return table
    const body = c.body.kind === "json" ? c.body.value : null
    if (!object(body) || bodyIssues(c).length) return invalidRequest()
    const rows = body.records
    if (!Array.isArray(rows) || !rows.length || rows.length > 10)
      return err(422, "INVALID_REQUEST_UNKNOWN", "Expected 1 to 10 records")
    const typecast = body.typecast === true
    const byId = body.returnFieldsByFieldId === true
    const pendingChoices = new Map<string, Set<string>>()
    if (body.performUpsert !== undefined) {
      if (
        !object(body.performUpsert) ||
        !Array.isArray(body.performUpsert.fieldsToMergeOn) ||
        body.performUpsert.fieldsToMergeOn.length < 1 ||
        body.performUpsert.fieldsToMergeOn.length > 3 ||
        !body.performUpsert.fieldsToMergeOn.every((k) => typeof k === "string")
      )
        return err(422, "INVALID_REQUEST_UNKNOWN", "Invalid performUpsert configuration")
      const mergeFields: Field[] = []
      for (const key of body.performUpsert.fieldsToMergeOn) {
        const field = table.fields.find((f) => f.name === key || f.id === key)
        if (!field) return err(422, "UNKNOWN_FIELD_NAME", `Unknown field name: ${key}`)
        mergeFields.push(field)
      }
      const existingRows = this.records
        .list({ order: "oldest" })
        .map((r) => r.value)
        .filter((r) => r.tableId === table.id)
      const planned: (
        | { kind: "update"; record: StoredRecord; fields: Record<string, unknown> }
        | { kind: "create"; fields: Record<string, unknown> }
      )[] = []
      const seenMatchedIds = new Set<string>()
      for (const row of rows) {
        if (!object(row) || row.id !== undefined)
          return err(422, "INVALID_REQUEST_UNKNOWN", "Upsert records must not include id")
        const incoming = this.recordFields(table, row.fields, {}, typecast, pendingChoices)
        if (incoming instanceof Response) return incoming
        const matches = existingRows.filter((existing) =>
          mergeFields.every(
            (mf) => JSON.stringify(existing.fields[mf.name]) === JSON.stringify(incoming[mf.name]),
          ),
        )
        if (matches.length > 1)
          return err(
            422,
            "INVALID_REQUEST_UNKNOWN",
            "Multiple records match performUpsert fieldsToMergeOn",
          )
        const match = matches[0]
        if (match) {
          if (seenMatchedIds.has(match.id))
            return err(422, "INVALID_REQUEST_UNKNOWN", "Duplicate upsert match in batch")
          seenMatchedIds.add(match.id)
          const merged = this.recordFields(
            table,
            row.fields,
            match.fields,
            typecast,
            pendingChoices,
          )
          if (merged instanceof Response) return merged
          planned.push({ kind: "update", record: match, fields: merged })
        } else {
          planned.push({ kind: "create", fields: incoming })
        }
      }
      const createdRecords: string[] = []
      const updatedRecords: string[] = []
      const records = this.sqlite.transaction(() => {
        const resolvedTable = this.applyPendingChoices(table, pendingChoices)
        return planned.map((item) => {
          if (item.kind === "update") {
            const next = { ...item.record, fields: item.fields }
            this.records.update(next.id, next)
            updatedRecords.push(next.id)
            return this.recordBody(resolvedTable, next, byId)
          }
          const created: StoredRecord = {
            id: this.ids.next("rec"),
            tableId: table.id,
            fields: item.fields,
            createdTime: new Date(this.now()).toISOString(),
          }
          this.records.insert(created.id, created)
          createdRecords.push(created.id)
          return this.recordBody(resolvedTable, created, byId)
        })
      })
      return jsonRes(200, { records, createdRecords, updatedRecords })
    }
    const plannedUpdates: { record: StoredRecord; fields: Record<string, unknown> }[] = []
    const seenIds = new Set<string>()
    for (const row of rows) {
      if (!object(row) || typeof row.id !== "string" || !row.id)
        return err(422, "INVALID_REQUEST_UNKNOWN", "Expected record id")
      if (seenIds.has(row.id))
        return err(422, "INVALID_REQUEST_UNKNOWN", `Duplicate record id: ${row.id}`)
      seenIds.add(row.id)
      const record = this.records.get(row.id)
      if (!record || record.tableId !== table.id) return notFound()
      const fields = this.recordFields(table, row.fields, record.fields, typecast, pendingChoices)
      if (fields instanceof Response) return fields
      plannedUpdates.push({ record, fields })
    }
    const records = this.sqlite.transaction(() => {
      const resolvedTable = this.applyPendingChoices(table, pendingChoices)
      return plannedUpdates.map(({ record, fields }) => {
        const next = { ...record, fields }
        this.records.update(next.id, next)
        return this.recordBody(resolvedTable, next, byId)
      })
    })
    return jsonRes(200, { records })
  }
  private uploadAttachment(c: OperationContext) {
    const a = this.access(c, "data.records:write")
    if (a instanceof Response) return a
    const record = this.records.get(String(c.params.recordId))
    const table = record && this.tables.get(record.tableId)
    if (!record || !table || table.baseId !== a.base.id) return notFound()
    const selector = c.params.attachmentFieldIdOrName
    const field = table.fields.find((f) => f.name === selector || f.id === selector)
    if (!field) return err(422, "UNKNOWN_FIELD_NAME", `Unknown field name: ${selector}`)
    if (field.type !== "multipleAttachments")
      return err(422, "INVALID_VALUE_FOR_COLUMN", `Invalid value for ${field.name}`)
    const body = c.body.kind === "json" ? c.body.value : null
    if (!object(body) || bodyIssues(c).length) return invalidRequest()
    const { contentType, file, filename } = body
    if (
      typeof filename !== "string" ||
      !filename ||
      typeof contentType !== "string" ||
      contentType.length > 255 ||
      !/^[!#$%&'*+.\w`|~-]+\/[!#$%&'*+.\w`|~-]+(?:;[ -~]+)?$/.test(contentType) ||
      typeof file !== "string" ||
      file.length > 4 * Math.ceil(maxAttachmentBytes / 3) ||
      !/^[A-Za-z0-9+/]*={0,2}$/.test(file)
    )
      return invalidRequest()
    let size: number
    try {
      size = atob(file).length
    } catch {
      return invalidRequest()
    }
    if (size > maxAttachmentBytes) return invalidRequest()
    const existing = Object.hasOwn(record.fields, field.name) ? record.fields[field.name] : []
    if (!Array.isArray(existing))
      return err(422, "INVALID_VALUE_FOR_COLUMN", `Invalid value for ${field.name}`)
    const key = crypto.randomUUID()
    const rawBase = c.request.headers.get("x-emulates-base-path") ?? ""
    const mountPrefix =
      rawBase.startsWith("/") &&
      !rawBase.includes("..") &&
      !rawBase.includes("?") &&
      !rawBase.includes("#")
        ? rawBase.replace(/\/+$/, "")
        : ""
    const url = `${requestBaseUrl(c.request)}${mountPrefix || this.namespacePath}${attachmentPath}/${key}`
    const updated = this.sqlite.transaction(() => {
      const id = this.ids.next("att")
      this.attachments.insert(key, { contentType, file })
      const next = {
        ...record,
        fields: {
          ...record.fields,
          [field.name]: [...existing, { id, filename, type: contentType, size, url }],
        },
      }
      this.records.update(record.id, next)
      return next
    })
    return jsonRes(200, this.recordBody(table, updated, true))
  }
  private downloadAttachment(c: OperationContext) {
    const attachment = this.attachments.get(String(c.params.downloadId))
    if (!attachment) return notFound()
    const decoded = atob(attachment.file)
    const bytes = new Uint8Array(decoded.length)
    for (let index = 0; index < bytes.length; index++) bytes[index] = decoded.charCodeAt(index)
    return new Response(bytes, {
      headers: {
        "content-type": attachment.contentType,
        "content-disposition": "attachment",
        "x-content-type-options": "nosniff",
        "cache-control": "no-store",
      },
    })
  }
  private createRecords(c: OperationContext) {
    const a = this.access(c, "data.records:write")
    if (a instanceof Response) return a
    const table = this.table(a.base.id, String(c.params.tableId))
    if (!table) return denied()
    const b = c.body.kind === "json" ? c.body.value : null
    if (!object(b) || bodyIssues(c).length)
      return err(422, "INVALID_REQUEST_UNKNOWN", "Invalid request")
    const single = object(b.fields),
      rows = single ? [{ fields: b.fields }] : b.records
    if (!Array.isArray(rows) || !rows.length || rows.length > 10)
      return err(422, "INVALID_REQUEST_UNKNOWN", "Expected 1 to 10 records")
    const typecast = b.typecast === true
    const pendingChoices = new Map<string, Set<string>>()
    const normalized: Record<string, unknown>[] = []
    for (const row of rows) {
      const fields = this.recordFields(
        table,
        object(row) ? row.fields : undefined,
        {},
        typecast,
        pendingChoices,
      )
      if (fields instanceof Response) return fields
      normalized.push(fields)
    }
    // Validate every record before writing any state or allocating identifiers.
    const records = this.sqlite.transaction(() => {
      const resolvedTable = this.applyPendingChoices(table, pendingChoices)
      return normalized.map((fields) => {
        const r = {
          id: this.ids.next("rec"),
          tableId: table.id,
          fields,
          createdTime: new Date(this.now()).toISOString(),
        }
        this.records.insert(r.id, r)
        return this.recordBody(resolvedTable, r, !!b.returnFieldsByFieldId)
      })
    })
    return annotateResponse(jsonRes(200, single ? records[0] : { records }), {
      ids: Object.fromEntries(records.map((r, i) => [`record${i}`, r.id])),
    })
  }
  private async exchange(c: OperationContext): Promise<Response> {
    const b = new URLSearchParams(
      c.body.kind === "form" ? (c.body.value as Record<string, string>) : {},
    )
    const basic = basicAuth(c.request),
      clientId = basic?.username ?? b.get("client_id") ?? "",
      client = this.clients.get(clientId)
    if (
      !client ||
      (client.secret ? basic?.password !== client.secret : basic !== undefined) ||
      (b.has("client_id") && b.get("client_id") !== clientId)
    )
      return oauthError("invalid_client")
    let source: Omit<Grant, "token" | "refreshToken" | "expiresAt" | "refreshExpiresAt">
    if (b.get("grant_type") === "authorization_code") {
      const code = this.codes.get(b.get("code") ?? "")
      // Airtable consumes authorization codes even when verification fails.
      if (code) this.codes.delete(code.code)
      if (
        !code ||
        code.expiresAt <= this.now() ||
        code.clientId !== clientId ||
        code.redirectUri !== b.get("redirect_uri")
      )
        return oauthError("invalid_grant")
      const verifier = b.get("code_verifier") ?? ""
      const digest = new Uint8Array(
        await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
      )
      const challenge = btoa(String.fromCharCode(...digest))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replaceAll("=", "")
      if (verifier.length < 43 || verifier.length > 128 || challenge !== code.challenge)
        return oauthError("invalid_grant")
      source = code
    } else if (b.get("grant_type") === "refresh_token") {
      const grant = this.grants
        .list({ order: "oldest" })
        .map((r) => r.value)
        .find(
          (g) =>
            g.refreshToken && g.refreshToken === b.get("refresh_token") && g.clientId === clientId,
        )
      if (!grant || grant.refreshExpiresAt <= this.now()) return oauthError("invalid_grant")
      const scopes = b.has("scope") ? (b.get("scope") ?? "").split(" ") : grant.scopes
      if (scopes.some((scope) => !grant.scopes.includes(scope))) return oauthError("invalid_scope")
      this.grants.delete(grant.token)
      source = { ...grant, scopes }
    } else return oauthError("unsupported_grant_type")
    const token = this.ids.next("mock_access"),
      refreshToken = this.ids.next("mock_refresh")
    const grant: Grant = {
      token,
      refreshToken,
      clientId,
      userId: source.userId,
      scopes: source.scopes,
      baseIds: source.baseIds,
      ...(source.email ? { email: source.email } : {}),
      expiresAt: this.now() + 3600000,
      refreshExpiresAt: this.now() + 60 * 86400000,
    }
    this.grants.insert(token, grant)
    return jsonRes(200, {
      access_token: token,
      refresh_token: refreshToken,
      expires_in: 3600,
      refresh_expires_in: 60 * 86400,
      scope: grant.scopes.join(" "),
      token_type: "Bearer ",
    })
  }
}
