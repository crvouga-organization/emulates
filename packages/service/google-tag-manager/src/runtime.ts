import {
  type AdminRoutes,
  createRuntime as createServiceRuntime,
  type FaultPreset,
  type RuntimeOptions,
  type ServiceRuntime,
} from "@crvouga/emulates-service"
import { GOOGLE_TAG_MANAGER_NAMESPACE, GoogleTagManagerAPI } from "./api.js"
import { document } from "./generated/openapi.js"
import type {
  ContainerInput,
  DataLayerPushInput,
  GoogleTagManagerSettings,
  Tag,
  Trigger,
} from "./types.js"

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, POST, PUT, DELETE, OPTIONS",
  "access-control-allow-headers": "content-type, x-emulates-namespace, x-emulates-admin-key",
}

const json = (status: number, body: unknown): Response =>
  Response.json(body, { status, headers: CORS_HEADERS })

const adminError = (status: number, message: string): Response => json(status, { error: message })

/**
 * Delay and failure presets for testing GTM container load failures and slow scripts.
 * Apply with `POST /__admin/faults {"preset": "<name>"}` or `runtime.applyPreset("<name>")`.
 */
export const GOOGLE_TAG_MANAGER_PRESETS: Record<string, FaultPreset> = {
  slow_container: {
    description: "Delay /gtm.js container script responses by 500ms",
    rules: [{ operationId: "GetContainerScript", delay: 500 }],
  },
  container_unavailable: {
    description: "Answer 503 for /gtm.js and /ns.html requests",
    rules: [
      {
        operationId: "GetContainerScript",
        status: 503,
        body: "Google Tag Manager temporarily unavailable",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "access-control-allow-origin": "*",
        },
      },
      {
        operationId: "GetNoScriptFrame",
        status: 503,
        body: "Google Tag Manager temporarily unavailable",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "access-control-allow-origin": "*",
        },
      },
    ],
  },
  rate_limited: {
    description: "Return 429 Too Many Requests on container requests",
    rules: [
      {
        operationId: "GetContainerScript",
        status: 429,
        body: "Too Many Requests",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "access-control-allow-origin": "*",
          "retry-after": "1",
        },
      },
      {
        operationId: "GetNoScriptFrame",
        status: 429,
        body: "Too Many Requests",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "access-control-allow-origin": "*",
          "retry-after": "1",
        },
      },
    ],
  },
  connection_drop: {
    description: "Drop the connection before serving /gtm.js",
    rules: [{ operationId: "GetContainerScript", drop: true }],
  },
}

const parseContainerInput = (raw: unknown, fallbackId?: string): ContainerInput => {
  if (!isRecord(raw)) throw new Error("container must be a JSON object")
  const id = typeof raw.id === "string" && raw.id.trim() ? raw.id.trim() : fallbackId
  if (!id) throw new Error("container.id must be a non-empty string")
  if (raw.name !== undefined && typeof raw.name !== "string") {
    throw new Error("container.name must be a string")
  }
  if (raw.triggers !== undefined && !Array.isArray(raw.triggers)) {
    throw new Error("container.triggers must be an array")
  }
  if (raw.tags !== undefined && !Array.isArray(raw.tags)) {
    throw new Error("container.tags must be an array")
  }
  return {
    id,
    ...(typeof raw.name === "string" ? { name: raw.name } : {}),
    ...(Array.isArray(raw.triggers) ? { triggers: raw.triggers as Trigger[] } : {}),
    ...(Array.isArray(raw.tags) ? { tags: raw.tags as Tag[] } : {}),
  }
}

/** Validate a boot settings payload (`--settings` / `EMULATES_SETTINGS` / fleet config). */
export const parseBootSettings = (raw: unknown): GoogleTagManagerSettings => {
  if (!isRecord(raw)) throw new Error("settings must be a JSON object")
  const settings: GoogleTagManagerSettings = {}
  if (raw.containers !== undefined) {
    if (!Array.isArray(raw.containers)) {
      throw new Error("settings.containers must be an array")
    }
    settings.containers = raw.containers.map((entry) => parseContainerInput(entry))
  }
  return settings
}

const parsePushBody = async (request: Request, body: unknown): Promise<unknown> => {
  if (body !== undefined) return body
  const text = await request.text()
  if (!text.trim()) return undefined
  return JSON.parse(text)
}

const adminRoutes = (runtime: ServiceRuntime<GoogleTagManagerAPI>): AdminRoutes => ({
  "GET /containers": ({ namespace }) =>
    json(200, { containers: runtime.instance(namespace).listContainers() }),
  "GET /containers/:id": ({ namespace, params }) => {
    const container = runtime.instance(namespace).getContainer(params.id ?? "")
    return container ? json(200, container) : adminError(404, "container not found")
  },
  "POST /containers": ({ body, namespace }) => {
    try {
      const input = parseContainerInput(body)
      return json(201, runtime.instance(namespace).upsertContainer(input))
    } catch (error) {
      return adminError(400, (error as Error).message)
    }
  },
  "PUT /containers/:id": ({ body, namespace, params }) => {
    try {
      const input = parseContainerInput(body, params.id)
      return json(200, runtime.instance(namespace).upsertContainer(input))
    } catch (error) {
      return adminError(400, (error as Error).message)
    }
  },
  "DELETE /containers/:id": ({ namespace, params }) => {
    const id = params.id ?? ""
    const deleted = runtime.instance(namespace).deleteContainer(id)
    return deleted ? json(200, { deleted: true, id }) : adminError(404, "container not found")
  },
  "OPTIONS /pushes": () => new Response(null, { status: 204, headers: CORS_HEADERS }),
  "POST /pushes": async ({ request, body, namespace }) => {
    try {
      const parsed = await parsePushBody(request, body)
      if (!isRecord(parsed) || typeof parsed.containerId !== "string") {
        return adminError(400, "containerId is required")
      }
      const recorded = runtime
        .instance(namespace)
        .recordPush(parsed as unknown as DataLayerPushInput)
      return json(201, recorded)
    } catch (error) {
      return adminError(400, (error as Error).message)
    }
  },
  "GET /pushes": ({ namespace, url }) => {
    const containerId = url.searchParams.get("containerId") ?? undefined
    const event = url.searchParams.get("event") ?? undefined
    const pushes = runtime.instance(namespace).listPushes({
      ...(containerId ? { containerId } : {}),
      ...(event ? { event } : {}),
    })
    return json(200, { pushes })
  },
  "DELETE /pushes": ({ namespace }) => {
    runtime.instance(namespace).clearPushes()
    return json(200, { cleared: true })
  },
  "GET /consent": ({ namespace, url }) => {
    const containerId = url.searchParams.get("containerId") ?? undefined
    const api = runtime.instance(namespace)
    return json(200, {
      ...(containerId ? { containerId } : {}),
      entries: api.listConsents(containerId),
      current: api.currentConsentState(containerId),
    })
  },
  "GET /tag-fires": ({ namespace, url }) => {
    const containerId = url.searchParams.get("containerId") ?? undefined
    const tagId = url.searchParams.get("tagId") ?? undefined
    const tagFires = runtime.instance(namespace).listTagFires({
      ...(containerId ? { containerId } : {}),
      ...(tagId ? { tagId } : {}),
    })
    return json(200, { tagFires })
  },
})

export type GoogleTagManagerRuntime = ServiceRuntime<GoogleTagManagerAPI>

export type GoogleTagManagerRuntimeOptions = Pick<
  RuntimeOptions<GoogleTagManagerAPI>,
  "sqlite" | "clock" | "seed" | "adminPrefix" | "adminKey" | "adminControls" | "onLog"
> & {
  containers?: readonly ContainerInput[]
  settings?: GoogleTagManagerSettings
}

export const createRuntime = ({
  containers,
  settings,
  ...options
}: GoogleTagManagerRuntimeOptions = {}): GoogleTagManagerRuntime => {
  const initialContainers = containers ?? settings?.containers
  return createServiceRuntime<GoogleTagManagerAPI>({
    ...options,
    name: GOOGLE_TAG_MANAGER_NAMESPACE,
    document,
    state: [{ name: "containers" }, { name: "pushes" }, { name: "consents" }, { name: "tagFires" }],
    presets: GOOGLE_TAG_MANAGER_PRESETS,
    admin: adminRoutes,
    create: ({ sqlite, namespace, publicNamespace, clock }) =>
      new GoogleTagManagerAPI({
        sqlite,
        namespace,
        publicNamespace,
        now: clock.now,
        ...(options.adminPrefix !== undefined ? { adminPrefix: options.adminPrefix } : {}),
        ...(initialContainers ? { containers: initialContainers } : {}),
      }),
  })
}
