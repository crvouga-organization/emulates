import {
  type AdminRoutes,
  createRuntime as createServiceRuntime,
  type FaultPreset,
  type RuntimeOptions,
  type ServiceRuntime,
} from "@crvouga/emulates-service"
import { credential, GOOGLE_ANALYTICS_NAMESPACE, GoogleAnalyticsAPI } from "./api.js"
import { corsPreflightResponse, stripNamespacePrefix, withCorsHeaders } from "./cors.js"
import { document } from "./generated/openapi.js"

/** Named fault presets for Google Analytics 4 and Google Ads browser tags. */
export const GOOGLE_ANALYTICS_PRESETS: Record<string, FaultPreset> = {
  collect_5xx: {
    description: "/g/collect and /mp/collect return 500 Internal Error",
    rules: ["CollectGA4", "CollectGA4Get", "CollectMeasurementProtocol"].map((operationId) => ({
      operationId,
      status: 500,
      body: { error: "Internal error" },
    })),
  },
  rate_limited: {
    description: "/mp/collect returns 429 Too Many Requests",
    rules: [
      {
        operationId: "CollectMeasurementProtocol",
        status: 429,
        body: { error: "Rate limit exceeded" },
        headers: { "retry-after": "1" },
      },
    ],
  },
  gtag_unavailable: {
    description: "/gtag/js returns 503 Service Unavailable",
    rules: [
      {
        operationId: "GetGtagScript",
        status: 503,
        body: "Service Unavailable",
        headers: { "content-type": "text/plain" },
      },
    ],
  },
  conversion_5xx: {
    description: "Google Ads conversion endpoints return 500 Internal Error",
    rules: ["RecordViewthroughConversion", "RecordConversion"].map((operationId) => ({
      operationId,
      status: 500,
      body: { error: "Internal error" },
    })),
  },
}

export type GoogleAnalyticsRuntime = ServiceRuntime<GoogleAnalyticsAPI>
export type GoogleAnalyticsRuntimeOptions = Pick<
  RuntimeOptions<GoogleAnalyticsAPI>,
  "sqlite" | "clock" | "seed" | "adminPrefix" | "adminKey" | "adminControls" | "onLog"
>

const adminRoutes = (runtime: GoogleAnalyticsRuntime): AdminRoutes => ({
  "GET /events": ({ namespace, url }) => {
    const api = runtime.instance(namespace)
    const measurementId = url.searchParams.get("measurement_id") ?? url.searchParams.get("tid")
    const clientId = url.searchParams.get("client_id") ?? url.searchParams.get("cid")
    const sessionId = url.searchParams.get("session_id") ?? url.searchParams.get("sid")
    const eventName = url.searchParams.get("event_name") ?? url.searchParams.get("en")
    const source = url.searchParams.get("source")

    let events = api.events.list({ order: "oldest" }).map((row) => row.value)
    if (measurementId) events = events.filter((e) => e.measurementId === measurementId)
    if (clientId) events = events.filter((e) => e.clientId === clientId)
    if (sessionId) events = events.filter((e) => e.sessionId === sessionId)
    if (eventName) events = events.filter((e) => e.eventName === eventName)
    if (source) events = events.filter((e) => e.source === source)

    return Response.json({ events })
  },

  "DELETE /events": ({ namespace }) => {
    const api = runtime.instance(namespace)
    const rows = api.events.list({ order: "oldest" })
    for (const row of rows) {
      api.events.delete(row.id)
    }
    return Response.json({ deleted: rows.length })
  },

  "GET /conversions": ({ namespace, url }) => {
    const api = runtime.instance(namespace)
    const conversionId = url.searchParams.get("conversion_id")
    const label = url.searchParams.get("label")
    const gclid = url.searchParams.get("gclid")
    const kind = url.searchParams.get("kind")

    let conversions = api.conversions.list({ order: "oldest" }).map((row) => row.value)
    if (conversionId) conversions = conversions.filter((c) => c.conversionId === conversionId)
    if (label) conversions = conversions.filter((c) => c.label === label)
    if (gclid) conversions = conversions.filter((c) => c.gclid === gclid)
    if (kind) conversions = conversions.filter((c) => c.kind === kind)

    return Response.json({ conversions })
  },

  "DELETE /conversions": ({ namespace }) => {
    const api = runtime.instance(namespace)
    const rows = api.conversions.list({ order: "oldest" })
    for (const row of rows) {
      api.conversions.delete(row.id)
    }
    return Response.json({ deleted: rows.length })
  },
})

export const createRuntime = (
  options: GoogleAnalyticsRuntimeOptions = {},
): GoogleAnalyticsRuntime => {
  const runtime = createServiceRuntime<GoogleAnalyticsAPI>({
    ...options,
    name: GOOGLE_ANALYTICS_NAMESPACE,
    document,
    credential,
    state: [{ name: "events" }, { name: "conversions" }],
    presets: GOOGLE_ANALYTICS_PRESETS,
    create: ({ sqlite, namespace, clock }) =>
      new GoogleAnalyticsAPI({ sqlite, namespace, now: clock.now }),
    admin: (rt) => adminRoutes(rt),
  })

  const inner = runtime.fetch
  const adminPrefix = options.adminPrefix ?? "/__admin"
  const fetch = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname
    const isAdmin = path === adminPrefix || path.startsWith(`${adminPrefix}/`)
    const isNamespacePrefixed = path.startsWith(`${adminPrefix}/ns/`)
    if (!isAdmin || isNamespacePrefixed) {
      const vendorPath = stripNamespacePrefix(path, adminPrefix)
      const preflight = corsPreflightResponse(request, vendorPath)
      if (preflight) return preflight
      const response = await inner(request)
      return withCorsHeaders(request, response, vendorPath)
    }
    return inner(request)
  }

  return Object.assign(runtime, { fetch })
}
