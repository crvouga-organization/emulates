import {
  type AdminRoutes,
  createRuntime as createServiceRuntime,
  type FaultPreset,
  type RuntimeOptions,
  type ServiceRuntime,
} from "@crvouga/emulates-service"
import { EMBEDS_NAMESPACE, EmbedsAPI } from "./api.js"
import { document } from "./generated/openapi.js"
import { type EmbedInput, type EmbedsSettings, parseBootSettings } from "./types.js"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const json = (status: number, body: unknown): Response => Response.json(body, { status })
const adminError = (status: number, message: string): Response => json(status, { error: message })

const CORS_ERROR_HEADERS: Record<string, string> = {
  "content-type": "text/plain; charset=utf-8",
  "access-control-allow-origin": "*",
  "cross-origin-resource-policy": "cross-origin",
}

/**
 * Delay and failure presets for verifying page layout when an embed is slow or unavailable.
 * Apply with `POST /__admin/faults {"preset": "<name>"}` or `runtime.applyPreset("<name>")`.
 */
export const EMBEDS_PRESETS: Record<string, FaultPreset> = {
  slow_embed: {
    description: "Delay embed responses by 500ms to test loading states and layout stability",
    rules: [
      { operationId: "GetEmbed", delay: 500 },
      { operationId: "HeadEmbed", delay: 500 },
    ],
  },
  embed_unavailable: {
    description: "Answer 503 Service Unavailable for embeds so tests can check fallback layout",
    rules: [
      {
        operationId: "GetEmbed",
        status: 503,
        body: "Embed service temporarily unavailable",
        headers: CORS_ERROR_HEADERS,
      },
      {
        operationId: "HeadEmbed",
        status: 503,
        headers: CORS_ERROR_HEADERS,
      },
    ],
  },
  embed_timeout: {
    description: "Drop the connection on embed requests to simulate a hung third-party host",
    rules: [{ operationId: "GetEmbed", drop: true }],
  },
  embed_not_found: {
    description: "Answer 404 Not Found for embed requests to test missing asset handling",
    rules: [
      {
        operationId: "GetEmbed",
        status: 404,
        body: "Embed not found",
        headers: CORS_ERROR_HEADERS,
      },
    ],
  },
  rate_limited: {
    description: "Return 429 Too Many Requests on embed asset requests",
    rules: [
      {
        operationId: "GetEmbed",
        status: 429,
        body: "Too Many Requests",
        headers: {
          ...CORS_ERROR_HEADERS,
          "retry-after": "1",
        },
      },
    ],
  },
  corrupt_script: {
    description: "Truncate embed responses to test partial or broken asset delivery",
    rules: [{ operationId: "GetEmbed", truncate: 12 }],
  },
}

const adminRoutes = (runtime: ServiceRuntime<EmbedsAPI>): AdminRoutes => ({
  "GET /embeds": ({ namespace }) => json(200, { embeds: runtime.instance(namespace).listEmbeds() }),
  "PUT /embeds": ({ body, namespace }) => {
    try {
      const api = runtime.instance(namespace)
      if (isRecord(body) && Array.isArray(body.embeds)) {
        const replace = body.replace === true
        const embeds = api.upsertEmbeds(body.embeds, replace)
        return json(200, { embeds })
      }
      const embed = api.upsertEmbed(body)
      return json(200, { embed, embeds: api.listEmbeds() })
    } catch (error) {
      return adminError(400, (error as Error).message)
    }
  },
  "DELETE /embeds": ({ url, body, namespace }) => {
    const api = runtime.instance(namespace)
    const queryPath = url.searchParams.get("path")
    const queryHost = url.searchParams.get("host")
    const bodyPath = isRecord(body) && typeof body.path === "string" ? body.path : null
    const bodyHost = isRecord(body) && typeof body.host === "string" ? body.host : null
    const targetPath = queryPath ?? bodyPath
    const targetHost = queryHost ?? bodyHost
    if (targetPath) {
      try {
        const removed = api.removeEmbed(targetPath, targetHost)
        return removed
          ? json(200, { deleted: true, path: targetPath, host: targetHost })
          : adminError(404, "embed not found")
      } catch (error) {
        return adminError(400, (error as Error).message)
      }
    }
    const deleted = api.clearEmbeds()
    return json(200, { deleted })
  },
  "GET /embed-requests": ({ url, namespace }) => {
    const host = url.searchParams.get("host")
    const path = url.searchParams.get("path")
    return json(200, {
      requests: runtime.instance(namespace).listRequests({ host, path }),
    })
  },
  "DELETE /embed-requests": ({ namespace }) => {
    const deleted = runtime.instance(namespace).clearRequests()
    return json(200, { deleted })
  },
})

export type EmbedsRuntime = ServiceRuntime<EmbedsAPI>

export type EmbedsRuntimeOptions = Pick<
  RuntimeOptions<EmbedsAPI>,
  "sqlite" | "clock" | "seed" | "adminPrefix" | "adminKey" | "adminControls" | "onLog"
> & {
  settings?: EmbedsSettings
  embeds?: readonly EmbedInput[]
}

export const createRuntime = ({
  settings,
  embeds,
  ...options
}: EmbedsRuntimeOptions = {}): EmbedsRuntime =>
  createServiceRuntime<EmbedsAPI>({
    ...options,
    name: EMBEDS_NAMESPACE,
    document,
    state: [{ name: "embeds" }, { name: "embed_requests" }],
    presets: EMBEDS_PRESETS,
    admin: adminRoutes,
    create: ({ sqlite, namespace, clock }) =>
      new EmbedsAPI({
        sqlite,
        namespace,
        now: clock.now,
        ...(settings ? { settings } : {}),
        ...(embeds ? { embeds } : {}),
      }),
  })

export { parseBootSettings }
