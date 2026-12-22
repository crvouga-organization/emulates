import {
  type AdminRoutes,
  bearerToken,
  type Clock,
  createRuntime as createServiceRuntime,
  type FaultPreset,
  type MockControls,
  type RequestLog,
  type ServiceRuntime,
} from "@crvouga/emulates-service"
import { VercelAIGatewayAPI, type VercelAIGatewayAPIOptions } from "./api.js"
import { document } from "./generated/openapi.js"
import type { ScriptedAnswerInput } from "./state.js"

const errorBody = (type: string, message: string, param: string | null = null) => ({
  error: { message, type, param, code: type },
})

export const VERCEL_AI_GATEWAY_PRESETS: Record<string, FaultPreset> = {
  rate_limited: {
    description: "Reject one request with a retryable gateway 429 (rate_limit_exceeded)",
    rules: [
      {
        count: 1,
        status: 429,
        headers: { "retry-after": "1" },
        body: errorBody("rate_limit_exceeded", "Rate limit exceeded."),
      },
    ],
  },
  authentication_error: {
    description: "Reject one request with gateway 401 (authentication_error)",
    rules: [
      {
        count: 1,
        status: 401,
        body: errorBody("authentication_error", "Invalid API key."),
      },
    ],
  },
  model_not_found: {
    description: "Reject one request with gateway 404 (model_not_found)",
    rules: [
      {
        count: 1,
        status: 404,
        body: errorBody("model_not_found", "Model not found.", "ai-language-model-id"),
      },
    ],
  },
  internal_server_error: {
    description: "Reject one request with gateway 500 (internal_server_error)",
    rules: [
      {
        count: 1,
        status: 500,
        body: errorBody("internal_server_error", "Internal gateway error."),
      },
    ],
  },
  service_unavailable: {
    description: "Reject one request with gateway 503 (service_unavailable)",
    rules: [
      {
        count: 1,
        status: 503,
        headers: { "retry-after": "1" },
        body: errorBody("service_unavailable", "Gateway temporarily unavailable."),
      },
    ],
  },
  slow_response: {
    description: "Delay one request before dispatch",
    rules: [{ count: 1, delayMs: 50 }],
  },
}

export type VercelAIGatewayRuntime = ServiceRuntime<VercelAIGatewayAPI>

export type VercelAIGatewayRuntimeOptions = Omit<VercelAIGatewayAPIOptions, "now" | "namespace"> & {
  adminPrefix?: string
  clock?: Clock | Pick<Clock, "now">
  seed?: number | string
  adminKey?: string
  /** Admin controls to boot with: clock, latency, faults, seed, a starting snapshot. */
  adminControls?: MockControls
  onLog?: (entry: RequestLog) => void
}

const adminError = (status: number, message: string) =>
  Response.json({ error: { type: "emulates_admin", message } }, { status })

const adminRoutes = (runtime: VercelAIGatewayRuntime): AdminRoutes => ({
  "POST /scripts": ({ namespace, body }) => {
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return adminError(400, "Expected a JSON object for scripted answer.")
    }
    try {
      const created = runtime.instance(namespace).addScript(body as ScriptedAnswerInput)
      return Response.json(created, { status: 201 })
    } catch (err) {
      return adminError(400, err instanceof Error ? err.message : "Invalid script.")
    }
  },
  "GET /scripts": ({ namespace }) =>
    Response.json({
      scripts: runtime
        .instance(namespace)
        .scripts.list({ order: "oldest" })
        .map((row) => row.value),
    }),
  "DELETE /scripts": ({ namespace }) => {
    runtime.instance(namespace).clearScripts()
    return Response.json({ cleared: true })
  },
  "GET /calls": ({ namespace }) =>
    Response.json({
      calls: runtime
        .instance(namespace)
        .calls.list({ order: "oldest" })
        .map((row) => row.value),
    }),
  "DELETE /calls": ({ namespace }) => {
    runtime.instance(namespace).clearCalls()
    return Response.json({ cleared: true })
  },
  "GET /models": ({ namespace }) =>
    Response.json({
      models: runtime
        .instance(namespace)
        .models.list({ order: "oldest" })
        .map((row) => row.value.id),
    }),
  "POST /models": ({ namespace, body }) => {
    if (
      typeof body !== "object" ||
      body === null ||
      Array.isArray(body) ||
      typeof (body as { id?: unknown }).id !== "string"
    ) {
      return adminError(400, "Expected { id: string }.")
    }
    try {
      const model = runtime.instance(namespace).registerModel((body as { id: string }).id)
      return Response.json(model, { status: 201 })
    } catch (err) {
      return adminError(400, err instanceof Error ? err.message : "Invalid model id.")
    }
  },
})

export const createRuntime = ({
  apiKeys,
  models,
  scripts,
  ...options
}: VercelAIGatewayRuntimeOptions = {}): VercelAIGatewayRuntime =>
  createServiceRuntime({
    ...options,
    name: "vercel-ai-gateway",
    document,
    credential: bearerToken,
    state: [{ name: "scripts" }, { name: "calls" }, { name: "models" }],
    presets: VERCEL_AI_GATEWAY_PRESETS,
    admin: adminRoutes,
    create: ({ sqlite, namespace, clock }) =>
      new VercelAIGatewayAPI({
        sqlite,
        namespace,
        now: clock.now,
        ...(apiKeys === undefined ? {} : { apiKeys }),
        ...(models === undefined ? {} : { models }),
        ...(scripts === undefined ? {} : { scripts }),
      }),
  })
