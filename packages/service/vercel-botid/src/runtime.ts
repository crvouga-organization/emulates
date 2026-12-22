import {
  createRuntime as createServiceRuntime,
  type FaultPreset,
  type RuntimeOptions,
  type ServiceRuntime,
} from "@crvouga/emulates-service"
import {
  type AddVerdictRuleInput,
  credential,
  VERCEL_BOTID_NAMESPACE,
  VercelBotIdAPI,
  type VercelBotIdAPIOptions,
  type VerdictInput,
} from "./api.js"
import { document } from "./generated/openapi.js"

export const VERCEL_BOTID_PRESETS: Record<string, FaultPreset> = {
  rate_limited: {
    description: "Rate limit BotID verdict requests with HTTP 429",
    rules: [
      {
        operationId: "CheckBotId",
        status: 429,
        headers: { "retry-after": "1" },
        body: { error: { code: "rate_limited", message: "Too many requests" } },
      },
    ],
  },
  server_error: {
    description: "Return HTTP 500 from BotID verdict checks",
    rules: [
      {
        operationId: "CheckBotId",
        status: 500,
        body: { error: { code: "internal_error", message: "BotID service error" } },
      },
    ],
  },
  unavailable: {
    description: "Return HTTP 503 from BotID verdict checks",
    rules: [
      {
        operationId: "CheckBotId",
        status: 503,
        body: { error: { code: "service_unavailable", message: "BotID service unavailable" } },
      },
    ],
  },
  timeout: {
    description: "Hold BotID verdict requests until they time out",
    rules: [{ operationId: "CheckBotId", timeout: "30s" }],
  },
  connection_drop: {
    description: "Drop the connection before returning a BotID verdict",
    rules: [{ operationId: "CheckBotId", drop: true }],
  },
  slow: {
    description: "Delay BotID verdict responses by 500ms",
    rules: [{ operationId: "CheckBotId", delay: 500 }],
  },
}

export type VercelBotIdRuntime = ServiceRuntime<VercelBotIdAPI>

export type VercelBotIdRuntimeOptions = Pick<
  RuntimeOptions<VercelBotIdAPI>,
  "sqlite" | "clock" | "seed" | "adminPrefix" | "adminKey" | "adminControls" | "onLog"
> &
  Pick<VercelBotIdAPIOptions, "defaultVerdict" | "requireChallengeHeaders" | "validTokens">

const parseObjectBody = (body: unknown): Record<string, unknown> | undefined =>
  body && typeof body === "object" && !Array.isArray(body)
    ? (body as Record<string, unknown>)
    : undefined

export const createRuntime = ({
  defaultVerdict,
  requireChallengeHeaders,
  validTokens,
  ...options
}: VercelBotIdRuntimeOptions = {}): VercelBotIdRuntime =>
  createServiceRuntime({
    ...options,
    name: VERCEL_BOTID_NAMESPACE,
    document,
    credential,
    presets: VERCEL_BOTID_PRESETS,
    state: [{ name: "config" }, { name: "rules" }, { name: "checks" }],
    create: ({ sqlite, namespace, clock }) =>
      new VercelBotIdAPI({
        sqlite,
        namespace,
        now: clock.now,
        ...(defaultVerdict === undefined ? {} : { defaultVerdict }),
        ...(requireChallengeHeaders === undefined ? {} : { requireChallengeHeaders }),
        ...(validTokens === undefined ? {} : { validTokens }),
      }),
    admin: (runtime) => ({
      "GET /verdict": ({ namespace }) => {
        const api = runtime.instance(namespace)
        return Response.json({ ...api.getConfig(), rules: api.listRules() })
      },
      "PUT /verdict": ({ body, namespace }) => {
        const payload = parseObjectBody(body)
        if (!payload) {
          return Response.json(
            { error: { code: "bad_request", message: "Expected a JSON object" } },
            { status: 400 },
          )
        }
        const config = runtime
          .instance(namespace)
          .setDefaultVerdict(payload as VerdictInput & { requireChallengeHeaders?: boolean })
        return Response.json(config)
      },
      "GET /rules": ({ namespace }) =>
        Response.json({ data: runtime.instance(namespace).listRules() }),
      "POST /rules": ({ body, namespace }) => {
        const payload = parseObjectBody(body)
        if (!payload) {
          return Response.json(
            { error: { code: "bad_request", message: "Expected a JSON object" } },
            { status: 400 },
          )
        }
        const rule = runtime.instance(namespace).addRule(payload as AddVerdictRuleInput)
        return Response.json(rule, { status: 201 })
      },
      "DELETE /rules": ({ namespace }) =>
        Response.json({ cleared: runtime.instance(namespace).clearRules() }),
      "DELETE /rules/:id": ({ params, namespace }) => {
        const deleted = runtime.instance(namespace).deleteRule(params.id ?? "")
        return deleted
          ? Response.json({ deleted: true })
          : Response.json(
              { error: { code: "not_found", message: "Rule not found" } },
              { status: 404 },
            )
      },
      "GET /checks": ({ url, namespace }) => {
        const path = url.searchParams.get("path") ?? undefined
        return Response.json({
          data: runtime.instance(namespace).listChecks(path ? { path } : undefined),
        })
      },
      "DELETE /checks": ({ namespace }) =>
        Response.json({ cleared: runtime.instance(namespace).clearChecks() }),
    }),
  })
