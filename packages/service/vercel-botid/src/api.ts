import {
  type APIOptions,
  annotateResponse,
  bootSqlite,
  Collection,
  createService,
  defineOperations,
  IdSequence,
} from "@crvouga/emulates-service"
import { document, type SupportedOperationId } from "./generated/openapi.js"

export const VERCEL_BOTID_NAMESPACE = "vercel-botid"

export const CHALLENGE_HEADERS = [
  "x-is-human",
  "x-kpsdk-ct",
  "x-kpsdk-cd",
  "x-vercel-botid-token",
] as const

export type VerdictPresetName = "human" | "bot" | "verified_bot"

export type Verdict = {
  isBot: boolean
  isVerifiedBot: boolean
  verifiedBotName?: string
  verifiedBotCategory?: string
  bypassed?: boolean
  classificationReason?: string
  responseHeadersToSet?: Record<string, string>
}

export type VerdictInput = {
  verdict?: VerdictPresetName
  isBot?: boolean
  isVerifiedBot?: boolean
  verifiedBotName?: string
  verifiedBotCategory?: string
  bypassed?: boolean
  classificationReason?: string
  responseHeadersToSet?: Record<string, string>
}

export type BotIdConfig = {
  defaultVerdict: Verdict
  requireChallengeHeaders: boolean
}

export type VerdictRule = {
  id: string
  path?: string
  pathPrefix?: string
  userAgent?: string
  userAgentContains?: string
  headers?: Record<string, string>
  missingChallengeHeaders?: boolean
  count?: number
  remaining?: number
  verdict: Verdict
  createdAt: number
}

export type AddVerdictRuleInput = VerdictInput & {
  path?: string
  pathPrefix?: string
  userAgent?: string
  userAgentContains?: string
  headers?: Record<string, string>
  missingChallengeHeaders?: boolean
  count?: number
}

export type BotCheckRecord = {
  id: string
  timestamp: string
  version?: string
  method?: string
  path: string
  userAgent?: string
  checkLevel?: string
  extraAllowedHosts?: string[]
  hasChallengeHeaders: boolean
  matchedRuleId?: string
  verdict: Verdict
}

export type VercelBotIdAPIOptions = APIOptions & {
  defaultVerdict?: VerdictInput
  requireChallengeHeaders?: boolean
  validTokens?: readonly string[]
}

const DEFAULT_HUMAN_VERDICT: Verdict = {
  isBot: false,
  isVerifiedBot: false,
}

export const credential = (request: Request): string | undefined => {
  const token = request.headers.get("x-vercel-oidc-token")?.trim()
  return token ? token : undefined
}

const errorResponse = (status: number, code: string, message: string) =>
  Response.json({ error: { code, message } }, { status })

const normalizeVerdict = (
  input: VerdictInput,
  fallback: Verdict = DEFAULT_HUMAN_VERDICT,
): Verdict => {
  let isBot = fallback.isBot
  let isVerifiedBot = fallback.isVerifiedBot
  if (input.verdict === "human") {
    isBot = false
    isVerifiedBot = false
  } else if (input.verdict === "bot") {
    isBot = true
    isVerifiedBot = false
  } else if (input.verdict === "verified_bot") {
    isBot = true
    isVerifiedBot = true
  }
  if (typeof input.isBot === "boolean") isBot = input.isBot
  if (typeof input.isVerifiedBot === "boolean") isVerifiedBot = input.isVerifiedBot

  const result: Verdict = { isBot, isVerifiedBot }
  if (typeof input.verifiedBotName === "string" && input.verifiedBotName.length > 0)
    result.verifiedBotName = input.verifiedBotName
  if (typeof input.verifiedBotCategory === "string" && input.verifiedBotCategory.length > 0)
    result.verifiedBotCategory = input.verifiedBotCategory
  if (typeof input.bypassed === "boolean") result.bypassed = input.bypassed
  if (typeof input.classificationReason === "string" && input.classificationReason.length > 0)
    result.classificationReason = input.classificationReason
  if (input.responseHeadersToSet && typeof input.responseHeadersToSet === "object") {
    const entries = Object.entries(input.responseHeadersToSet).filter(
      (entry): entry is [string, string] => typeof entry[1] === "string",
    )
    if (entries.length > 0) result.responseHeadersToSet = Object.fromEntries(entries)
  }
  return result
}

const normalizePath = (payload: Record<string, unknown>): string => {
  if (typeof payload.path === "string" && payload.path.length > 0) {
    return payload.path.split("?")[0] || "/"
  }
  if (typeof payload.url === "string" && payload.url.length > 0) {
    if (payload.url.startsWith("/")) return payload.url.split("?")[0] || "/"
    try {
      return new URL(payload.url).pathname || "/"
    } catch {
      return payload.url.split("?")[0] || "/"
    }
  }
  return "/"
}

const normalizeForwardedHeaders = (raw: unknown): Record<string, string> => {
  const out: Record<string, string> = Object.create(null)
  if (!raw || typeof raw !== "object") return out
  // `checkBotId()` sends `Object.entries(headers)`. A header it dropped arrives as `[name, null]`.
  const entries: unknown[] = Array.isArray(raw) ? raw : Object.entries(raw)
  for (const entry of entries) {
    if (!Array.isArray(entry) || typeof entry[0] !== "string") continue
    const lower = entry[0].toLowerCase()
    const values = (Array.isArray(entry[1]) ? entry[1] : [entry[1]]).filter(
      (item): item is string => typeof item === "string",
    )
    if (values.length === 0) continue
    const joined = values.join(", ")
    out[lower] = out[lower] === undefined ? joined : `${out[lower]}, ${joined}`
  }
  return out
}

const hasChallengeHeader = (
  forwardedHeaders: Record<string, string>,
  hasForwardedMap: boolean,
  request: Request,
): boolean => {
  for (const name of CHALLENGE_HEADERS) {
    const fromPayload = forwardedHeaders[name]
    if (typeof fromPayload === "string" && fromPayload.trim().length > 0) return true
    if (!hasForwardedMap) {
      const fromRequest = request.headers.get(name)
      if (fromRequest && fromRequest.trim().length > 0) return true
    }
  }
  return false
}

const buildChallengeScript = (token: string): string => {
  const escapedToken = JSON.stringify(token)
  return [
    "(() => {",
    `  const token = ${escapedToken};`,
    '  const challengeData = "emulated-botid-v3";',
    "  const challengeHeaders = {",
    '    "x-is-human": "1",',
    '    "x-kpsdk-ct": token,',
    '    "x-kpsdk-cd": challengeData,',
    "  };",
    '  const g = typeof globalThis !== "undefined" ? globalThis : window;',
    // The SDK's client replaces `V_C.push` with the resolver it awaits before every
    // protected request, then sends the challenge headers itself. A non-zero `b` tells
    // it the visitor needs no second stage. Without the client, the array keeps the
    // result for one that starts later.
    '  const sdkWaiting = Boolean(g.V_C) && Object.hasOwn(g.V_C, "push");',
    "  g.V_C = g.V_C || [];",
    "  g.V_C.push({ b: 1 });",
    "  g.__botidChallenge = {",
    "    completed: true,",
    "    token,",
    "    headers: challengeHeaders,",
    "    getHeaders: () => ({ ...challengeHeaders }),",
    "  };",
    '  if (typeof g.fetch === "function" && !g.__botidFetchWrapped && !sdkWaiting) {',
    "    const origFetch = g.fetch.bind(g);",
    "    g.__botidFetchWrapped = true;",
    "    g.fetch = (input, init) => {",
    "      const nextInit = init ? { ...init } : {};",
    "      const headers = new Headers(",
    '        nextInit.headers ?? (typeof Request !== "undefined" && input instanceof Request ? input.headers : undefined),',
    "      );",
    "      for (const [k, v] of Object.entries(challengeHeaders)) {",
    "        if (!headers.has(k)) headers.set(k, v);",
    "      }",
    "      nextInit.headers = headers;",
    "      return origFetch(input, nextInit);",
    "    };",
    "  }",
    '  if (typeof g.dispatchEvent === "function" && typeof g.CustomEvent === "function") {',
    '    g.dispatchEvent(new g.CustomEvent("botid:ready", { detail: g.__botidChallenge }));',
    "  }",
    "})();",
  ].join("\n")
}

const ruleMatches = (
  rule: VerdictRule,
  ctx: {
    path: string
    userAgent?: string
    headers: Record<string, string>
    hasChallengeHeaders: boolean
  },
): boolean => {
  if (rule.remaining !== undefined && rule.remaining <= 0) return false
  if (rule.path !== undefined && ctx.path !== rule.path) return false
  if (rule.pathPrefix !== undefined && !ctx.path.startsWith(rule.pathPrefix)) return false
  if (rule.userAgent !== undefined) {
    if (!ctx.userAgent || ctx.userAgent.toLowerCase() !== rule.userAgent.toLowerCase()) return false
  }
  if (rule.userAgentContains !== undefined) {
    if (!ctx.userAgent?.toLowerCase().includes(rule.userAgentContains.toLowerCase())) return false
  }
  if (rule.headers !== undefined) {
    for (const [key, expected] of Object.entries(rule.headers)) {
      if (ctx.headers[key.toLowerCase()] !== expected) return false
    }
  }
  if (rule.missingChallengeHeaders !== undefined) {
    if (rule.missingChallengeHeaders && ctx.hasChallengeHeaders) return false
    if (!rule.missingChallengeHeaders && !ctx.hasChallengeHeaders) return false
  }
  return true
}

export class VercelBotIdAPI {
  readonly config: Collection<BotIdConfig>
  readonly rules: Collection<VerdictRule>
  readonly checks: Collection<BotCheckRecord>
  private readonly ids: IdSequence
  private readonly now: () => number
  private readonly initialConfig: BotIdConfig
  private readonly validTokens: ReadonlySet<string> | undefined
  private readonly service: ReturnType<typeof createService>

  constructor(options: VercelBotIdAPIOptions = {}) {
    const sqlite = bootSqlite(options.sqlite)
    const namespace = options.namespace ?? VERCEL_BOTID_NAMESPACE
    this.now = options.now ?? (() => Date.now())
    this.ids = new IdSequence(sqlite, namespace)
    this.config = new Collection(sqlite, namespace, "config")
    this.rules = new Collection(sqlite, namespace, "rules")
    this.checks = new Collection(sqlite, namespace, "checks")
    this.validTokens = options.validTokens ? new Set(options.validTokens) : undefined
    this.initialConfig = {
      defaultVerdict: options.defaultVerdict
        ? normalizeVerdict(options.defaultVerdict)
        : { ...DEFAULT_HUMAN_VERDICT },
      requireChallengeHeaders: options.requireChallengeHeaders ?? false,
    }

    this.service = createService({
      document,
      sqlite,
      namespace,
      now: this.now,
      notFound: () => errorResponse(404, "not_found", "Not found"),
      onError: () => errorResponse(500, "internal_error", "Internal error"),
      handlers: defineOperations<SupportedOperationId>({
        GetChallenge: () => {
          const token = this.ids.next("botid_tok")
          return new Response(buildChallengeScript(token), {
            status: 200,
            headers: {
              "content-type": "application/javascript; charset=utf-8",
              "cache-control": "no-store",
              "access-control-allow-origin": "*",
              "x-kpsdk-ct": token,
            },
          })
        },

        ProxyChallengeGet: ({ params }) => {
          const path = params.path ?? ""
          const token = this.ids.next("botid_tok")
          if (path.endsWith(".js")) {
            return new Response(buildChallengeScript(token), {
              status: 200,
              headers: {
                "content-type": "application/javascript; charset=utf-8",
                "cache-control": "no-store",
                "access-control-allow-origin": "*",
                "x-kpsdk-ct": token,
              },
            })
          }
          return Response.json(
            { ok: true, path, token },
            {
              status: 200,
              headers: {
                "cache-control": "no-store",
                "access-control-allow-origin": "*",
                "x-kpsdk-ct": token,
              },
            },
          )
        },

        ProxyChallengePost: ({ params }) => {
          const path = params.path ?? ""
          const token = this.ids.next("botid_tok")
          return Response.json(
            { ok: true, path, token },
            {
              status: 200,
              headers: {
                "cache-control": "no-store",
                "access-control-allow-origin": "*",
                "x-kpsdk-ct": token,
              },
            },
          )
        },

        ProxyChallengeOptions: () =>
          new Response(null, {
            status: 204,
            headers: {
              "access-control-allow-origin": "*",
              "access-control-allow-methods": "GET, POST, OPTIONS",
              "access-control-allow-headers": "*",
            },
          }),

        CheckBotId: ({ request, query, body, now }) => {
          const token = credential(request)
          if (!token || (this.validTokens && !this.validTokens.has(token))) {
            return errorResponse(
              401,
              "unauthorized",
              "Missing or invalid x-vercel-oidc-token header",
            )
          }

          let payload: Record<string, unknown> = {}
          if (body.kind === "json") {
            if (!body.value || typeof body.value !== "object" || Array.isArray(body.value)) {
              return errorResponse(400, "bad_request", "Request body must be a JSON object")
            }
            payload = body.value as Record<string, unknown>
          } else if (body.kind !== "empty") {
            return errorResponse(400, "bad_request", "Request body must be valid JSON")
          }

          const path = normalizePath(payload)
          const hasForwardedMap =
            payload.headers !== undefined &&
            payload.headers !== null &&
            typeof payload.headers === "object"
          const forwardedHeaders = normalizeForwardedHeaders(payload.headers)
          const userAgent =
            typeof payload.userAgent === "string"
              ? payload.userAgent
              : (forwardedHeaders["user-agent"] ?? request.headers.get("user-agent") ?? undefined)
          const hasChallengeHeaders = hasChallengeHeader(forwardedHeaders, hasForwardedMap, request)
          const checkLevel = typeof payload.checkLevel === "string" ? payload.checkLevel : undefined
          const extraAllowedHosts = Array.isArray(payload.extraAllowedHosts)
            ? payload.extraAllowedHosts.filter((item): item is string => typeof item === "string")
            : undefined
          const method = typeof payload.method === "string" ? payload.method : undefined
          const version = typeof query.v === "string" ? query.v : undefined

          const cfg = this.getConfig()
          let verdict: Verdict = { ...cfg.defaultVerdict }
          let matchedRuleId: string | undefined

          for (const entry of this.rules.list({ order: "oldest" })) {
            const rule = entry.value
            if (
              ruleMatches(rule, {
                path,
                ...(userAgent === undefined ? {} : { userAgent }),
                headers: forwardedHeaders,
                hasChallengeHeaders,
              })
            ) {
              verdict = { ...rule.verdict }
              matchedRuleId = rule.id
              if (rule.remaining !== undefined) {
                this.rules.update(rule.id, { ...rule, remaining: rule.remaining - 1 })
              }
              break
            }
          }

          if (matchedRuleId === undefined && cfg.requireChallengeHeaders && !hasChallengeHeaders) {
            verdict = {
              isBot: true,
              isVerifiedBot: false,
              classificationReason: "missing_challenge_headers",
            }
          }

          const checkId = this.ids.next("chk")
          const record: BotCheckRecord = {
            id: checkId,
            timestamp: new Date(now()).toISOString(),
            ...(version === undefined ? {} : { version }),
            ...(method === undefined ? {} : { method }),
            path,
            ...(userAgent === undefined ? {} : { userAgent }),
            ...(checkLevel === undefined ? {} : { checkLevel }),
            ...(extraAllowedHosts === undefined ? {} : { extraAllowedHosts }),
            hasChallengeHeaders,
            ...(matchedRuleId === undefined ? {} : { matchedRuleId }),
            verdict,
          }
          this.checks.insert(checkId, record)

          return annotateResponse(Response.json(verdict, { status: 200 }), {
            ids: { check: checkId },
          })
        },
      }),
    })
  }

  getConfig(): BotIdConfig {
    return (
      this.config.get("default") ?? {
        defaultVerdict: { ...this.initialConfig.defaultVerdict },
        requireChallengeHeaders: this.initialConfig.requireChallengeHeaders,
      }
    )
  }

  setDefaultVerdict(input: VerdictInput & { requireChallengeHeaders?: boolean }): BotIdConfig {
    const current = this.getConfig()
    const hasVerdictFields =
      input.verdict !== undefined ||
      input.isBot !== undefined ||
      input.isVerifiedBot !== undefined ||
      input.verifiedBotName !== undefined ||
      input.verifiedBotCategory !== undefined ||
      input.bypassed !== undefined ||
      input.classificationReason !== undefined ||
      input.responseHeadersToSet !== undefined
    const next: BotIdConfig = {
      defaultVerdict: hasVerdictFields
        ? normalizeVerdict(input, current.defaultVerdict)
        : current.defaultVerdict,
      requireChallengeHeaders:
        typeof input.requireChallengeHeaders === "boolean"
          ? input.requireChallengeHeaders
          : current.requireChallengeHeaders,
    }
    if (this.config.has("default")) {
      this.config.update("default", next)
    } else {
      this.config.insert("default", next)
    }
    return next
  }

  addRule(input: AddVerdictRuleInput): VerdictRule {
    const id = this.ids.next("rule")
    const count =
      typeof input.count === "number" && Number.isInteger(input.count) && input.count >= 0
        ? input.count
        : undefined
    const rule: VerdictRule = {
      id,
      ...(typeof input.path === "string" ? { path: input.path } : {}),
      ...(typeof input.pathPrefix === "string" ? { pathPrefix: input.pathPrefix } : {}),
      ...(typeof input.userAgent === "string" ? { userAgent: input.userAgent } : {}),
      ...(typeof input.userAgentContains === "string"
        ? { userAgentContains: input.userAgentContains }
        : {}),
      ...(input.headers && typeof input.headers === "object"
        ? { headers: { ...input.headers } }
        : {}),
      ...(typeof input.missingChallengeHeaders === "boolean"
        ? { missingChallengeHeaders: input.missingChallengeHeaders }
        : {}),
      ...(count === undefined ? {} : { count, remaining: count }),
      verdict: normalizeVerdict(input),
      createdAt: this.now(),
    }
    this.rules.insert(id, rule)
    return rule
  }

  listRules(): VerdictRule[] {
    return this.rules.list({ order: "oldest" }).map(({ value }) => value)
  }

  deleteRule(id: string): boolean {
    if (!this.rules.get(id)) return false
    this.rules.delete(id)
    return true
  }

  clearRules(): number {
    const entries = this.rules.list()
    for (const entry of entries) this.rules.delete(entry.id)
    return entries.length
  }

  listChecks(filter?: { path?: string }): BotCheckRecord[] {
    const all = this.checks.list({ order: "oldest" }).map(({ value }) => value)
    if (filter?.path) return all.filter((entry) => entry.path === filter.path)
    return all
  }

  clearChecks(): number {
    const entries = this.checks.list()
    for (const entry of entries) this.checks.delete(entry.id)
    return entries.length
  }

  fetch(request: Request) {
    return this.service.fetch(request)
  }

  reset() {
    return this.service.reset()
  }
}
