import { Collection } from "@crvouga/mockingbird-service"
import type { SqliteClient } from "@crvouga/mockingbird-sqlite"
import { sha256 } from "./fingerprint.js"
import { HermesError, record, unsupported } from "./runs.js"

export type Scope = { profile: string; identity: string }
export type HermesFixtures = {
  profile?: "v2026.8.31" | "v2026.9.24" | "v0.22.5"
  capacity?: number
  identities?: Record<string, Scope>
  authFailure?: 401 | 403
}
export function invalid(): never {
  throw new HermesError(400, "Invalid fixture parameters", "invalid_params")
}
export function scopeDigest(value: unknown) {
  if (
    !record(value) ||
    typeof value.profile !== "string" ||
    !value.profile ||
    value.profile.includes("\0") ||
    typeof value.identity !== "string" ||
    !value.identity ||
    value.identity.includes("\0")
  )
    return invalid()
  return sha256(`${value.profile}\0${value.identity}`)
}
export class FixtureAccess {
  private readonly revoked: Collection<boolean>
  constructor(
    sqlite: SqliteClient,
    namespace: string,
    private readonly options: HermesFixtures,
  ) {
    this.revoked = new Collection(sqlite, namespace, "hermes-revoked")
    if (
      options.capacity !== undefined &&
      (!Number.isSafeInteger(options.capacity) || options.capacity < 0)
    )
      invalid()
  }
  async revoke(body: unknown) {
    this.revoked.insert(await scopeDigest(body), true)
    return { revoked: true }
  }
  async resolve(request: Request): Promise<string | undefined> {
    const identities = this.options.identities
    if (!identities) return undefined
    const label = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1]
    if (label && Object.hasOwn(identities, label)) {
      const scope = await scopeDigest(identities[label])
      if (!this.revoked.has(scope)) return scope
    }
    throw new HermesError(this.options.authFailure ?? 401, "Fixture access denied", "access_denied")
  }
}
type Message = { id: string | number; timestamp: number; role: string }
type Session = {
  model: string
  messages: Message[]
  source: string
  title: string
  started_at: number
  last_active: number
  compacted: boolean
  job_id?: string
}
function pageNumber(value: string | null, fallback: number, max: number) {
  return value !== null && /^\d+$/.test(value) ? Math.min(Number(value), max) : fallback
}
export class SessionFixtures {
  private readonly sessions: Collection<Session>
  constructor(
    sqlite: SqliteClient,
    namespace: string,
    private readonly now: () => number,
  ) {
    this.sessions = new Collection(sqlite, namespace, "hermes-sessions")
  }
  seed(scope: string, id: string, body: unknown) {
    if (!record(body) || typeof body.model !== "string" || !Array.isArray(body.messages))
      return invalid()
    const messages = body.messages
    if (
      messages.some(
        (m) =>
          !record(m) ||
          !(typeof m.id === "string" || Number.isSafeInteger(m.id)) ||
          !Number.isFinite(m.timestamp) ||
          typeof m.role !== "string",
      ) ||
      new Set(messages.map((m) => m.id)).size !== messages.length
    )
      return invalid()
    messages.sort((a, b) => a.timestamp - b.timestamp)
    const {
      source = "api",
      title = "",
      compacted = false,
      job_id,
      started_at = messages[0]?.timestamp ?? this.now() / 1000,
    } = body
    const last_active = body.last_active ?? messages.at(-1)?.timestamp ?? started_at
    if (
      typeof source !== "string" ||
      typeof title !== "string" ||
      typeof compacted !== "boolean" ||
      (job_id !== undefined && typeof job_id !== "string") ||
      !Number.isFinite(started_at) ||
      !Number.isFinite(last_active)
    )
      return invalid()
    this.sessions.insert(JSON.stringify([scope, id]), {
      model: body.model,
      messages,
      source,
      title,
      compacted,
      started_at,
      last_active,
      ...(job_id !== undefined ? { job_id } : {}),
    })
    return { session_id: id, count: messages.length }
  }
  list(scope: string, q: URLSearchParams) {
    const limit = pageNumber(q.get("limit"), 50, 200)
    const offset = pageNumber(q.get("offset"), 0, 1_000_000)
    const source = q.get("source")
    const compacted = ["true", "1"].includes(q.get("include_compacted")?.toLowerCase() ?? "")
    const rows = this.sessions
      .list({
        order: "oldest",
        where: (s) => (!source || s.source === source) && (compacted || !s.compacted),
      })
      .filter((row) => JSON.parse(row.id)[0] === scope)
      .sort((a, b) => b.value.last_active - a.value.last_active || a.seq - b.seq)
    const data = rows
      .slice(offset, offset + limit)
      .map((row) => this.metadata(JSON.parse(row.id)[1], row.value))
    return { object: "list", data, limit, offset, has_more: offset + data.length < rows.length }
  }
  private metadata(id: string, { messages, ...metadata }: Session) {
    return { id, ...metadata, message_count: messages.length }
  }
  private get(scope: string, id: string) {
    const session = this.sessions.get(JSON.stringify([scope, id]))
    if (!session) {
      if (this.sessions.list().some((row) => JSON.parse(row.id)[1] === id))
        throw new HermesError(403, "Session access denied", "access_denied")
      throw new HermesError(404, `Session not found: ${id}`, "session_not_found")
    }
    return session
  }
  remove(scope: string, id: string, race: boolean) {
    this.get(scope, id)
    const key = JSON.stringify([scope, id])
    if (race) this.sessions.delete(key)
    return { object: "hermes.session.deleted", id, deleted: this.sessions.delete(key) }
  }
  read(scope: string, id: string, q?: URLSearchParams) {
    const session = this.get(scope, id)
    if (!q) return { object: "hermes.session", session: this.metadata(id, session) }
    if (q.has("include_compacted")) return unsupported("compacted session history")
    const order = q.get("order") ?? (q.has("limit") ? "oldest" : "latest")
    const limitText = q.get("limit") ?? "500"
    const offsetText = q.get("offset") ?? "0"
    if (
      !["latest", "oldest"].includes(order) ||
      ![limitText, offsetText].every((v) => /^\d+$/.test(v) && Number.isSafeInteger(Number(v)))
    )
      throw new HermesError(400, "Invalid pagination", "invalid_pagination")
    const limit = Math.min(500, Number(limitText))
    const offset = Number(offsetText)
    const messages = session.messages
    const end = Math.max(0, messages.length - offset)
    const data =
      order === "latest"
        ? messages.slice(Math.max(0, end - limit), end)
        : messages.slice(offset, offset + limit)
    return {
      object: "list",
      session_id: id,
      data,
      has_more: offset + data.length < messages.length,
      pagination: { limit, offset, order, returned: data.length },
    }
  }
}
