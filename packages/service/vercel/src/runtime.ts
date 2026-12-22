import {
  type AdminRoutes,
  parseSince,
  type RuntimeOptions,
  type ServiceRuntime,
  createRuntime as serviceRuntime,
} from "@crvouga/emulates-service"
import { document, VERCEL_NAMESPACE, VercelAPI, type VercelAPIOptions } from "./index.js"
export type VercelRuntimeOptions = Pick<
  RuntimeOptions<VercelAPI>,
  | "sqlite"
  | "clock"
  | "seed"
  | "adminPrefix"
  | "adminKey"
  | "adminControls"
  | "onLog"
  | "journalSize"
  | "maxCheckpoints"
> &
  Pick<VercelAPIOptions, "deploymentWebhook" | "fixtures" | "baseUrl" | "tokens">
export type VercelRuntime = ServiceRuntime<VercelAPI>

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
const adminError = (status: number, message: string) =>
  json(status, { error: { type: "emulates_admin", message } })

const adminRoutes = (runtime: ServiceRuntime<VercelAPI>): AdminRoutes => {
  const api = (namespace: string) => runtime.instance(namespace)
  return {
    "GET /analytics": ({ url, namespace }) => {
      const since = parseSince(url.searchParams.get("since"))
      if (since === null) return adminError(400, "since must be epoch ms or ISO-8601")
      const typeParam = url.searchParams.get("type")
      if (typeParam !== null && typeParam !== "pageview" && typeParam !== "event") {
        return adminError(400, 'type must be "pageview" or "event"')
      }
      const name = url.searchParams.get("name")
      const path = url.searchParams.get("path")
      return json(200, {
        events: api(namespace).analyticsEvents({
          ...(typeParam ? { type: typeParam } : {}),
          ...(name !== null ? { name } : {}),
          ...(path !== null ? { path } : {}),
          ...(since !== undefined ? { since } : {}),
        }),
      })
    },
    "DELETE /analytics": ({ namespace }) =>
      json(200, { cleared: api(namespace).clearAnalyticsEvents() }),
    "GET /speed-insights": ({ url, namespace }) => {
      const since = parseSince(url.searchParams.get("since"))
      if (since === null) return adminError(400, "since must be epoch ms or ISO-8601")
      const name =
        url.searchParams.get("name") ??
        url.searchParams.get("metric") ??
        url.searchParams.get("event_name")
      const page = url.searchParams.get("page") ?? url.searchParams.get("route")
      return json(200, {
        vitals: api(namespace).speedInsightsVitals({
          ...(name !== null ? { name } : {}),
          ...(page !== null ? { page } : {}),
          ...(since !== undefined ? { since } : {}),
        }),
      })
    },
    "DELETE /speed-insights": ({ namespace }) =>
      json(200, { cleared: api(namespace).clearSpeedInsightsVitals() }),
  }
}

export function createRuntime(options: VercelRuntimeOptions = {}): VercelRuntime {
  return serviceRuntime({
    ...options,
    name: VERCEL_NAMESPACE,
    presets: {
      deployment_read_forbidden: {
        description: "Fail one deployment enrichment read independently of webhook delivery",
        rules: [
          {
            operationId: "GET /v13/deployments/:idOrUrl",
            count: 1,
            status: 403,
            body: { error: { code: "forbidden", message: "Access denied" } },
          },
        ],
      },
    },
    document,
    admin: adminRoutes,
    create: ({ sqlite, namespace, publicNamespace, adminPrefix, clock, rng }) =>
      new VercelAPI({
        sqlite,
        namespace,
        publicNamespace,
        adminPrefix,
        now: clock.now,
        random: rng.next,
        ...(options.deploymentWebhook ? { deploymentWebhook: options.deploymentWebhook } : {}),
        ...(options.fixtures ? { fixtures: options.fixtures } : {}),
        ...(options.baseUrl ? { baseUrl: options.baseUrl } : {}),
        ...(options.tokens ? { tokens: options.tokens } : {}),
      }),
  })
}
