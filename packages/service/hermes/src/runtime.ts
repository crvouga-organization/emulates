import {
  type AdminRoute,
  createRuntime as createServiceRuntime,
  jsonRes,
  type RuntimeOptions,
  type ServiceRuntime,
} from "@crvouga/mockingbird-service"
import { type HermesFixtures, scopeDigest } from "./fixtures.js"
import { document } from "./generated/openapi.js"
import { HERMES_NAMESPACE, HermesAPI } from "./index.js"
import { presets } from "./presets.js"
import { HermesError, record, unsupported } from "./runs.js"

export type HermesRuntimeOptions = Pick<
  RuntimeOptions<HermesAPI>,
  | "sqlite"
  | "clock"
  | "seed"
  | "adminKey"
  | "adminControls"
  | "onLog"
  | "journalSize"
  | "maxCheckpoints"
> & { fixtures?: HermesFixtures }
export type HermesRuntime = ServiceRuntime<HermesAPI>

/** Standard controls and Timeline coordination; no provider-local history. */
export const createRuntime = (options: HermesRuntimeOptions = {}): HermesRuntime => {
  const runtime: HermesRuntime = createServiceRuntime<HermesAPI>({
    ...options,
    name: HERMES_NAMESPACE,
    document,
    presets,
    beforeRestore: (api) => api.idempotency.events.reset(),
    onClockChange: (namespace) => {
      const api = runtime?.instance(namespace)
      api?.idempotency.events.tick()
      api?.jobs.tick()
    },
    admin: (host) => {
      const command =
        (apply: (api: HermesAPI, id: string, body: unknown) => unknown): AdminRoute =>
        async ({ params, namespace, body }) => {
          try {
            const result = await apply(host.instance(namespace), params.id ?? "", body)
            host.checkpoint(namespace)
            return jsonRes(200, result)
          } catch (error) {
            if (error instanceof HermesError) return jsonRes(error.status, error.envelope())
            throw error
          }
        }
      return {
        "POST /hermes/sweep": command((api) => api.idempotency.sweep()),
        "POST /hermes/restart": command((api, _id, body) => {
          if (
            record(body) &&
            Object.keys(body).length === 1 &&
            typeof body.run_id === "string" &&
            options.fixtures?.profile === "v0.22.5"
          )
            return api.idempotency.observe(body.run_id, { status: "unknown" })
          return api.idempotency.restart(body)
        }),
        "POST /hermes/scope": command((api, _id, body) => ({
          ...api.idempotency.setScope(body),
          simulated: true,
        })),
        "POST /hermes/runs/:id/observe": command((api, id, body) =>
          api.idempotency.observe(id, body),
        ),
        "POST /hermes/runs/:id/events": command(async (api, id, body) => {
          if (!options.fixtures?.profile)
            return unsupported("enable a fixture profile to stream events")
          return api.idempotency.events.script(await api.idempotency.adminGet(id), body)
        }),
        "POST /hermes/revoke": command((api, _id, body) => api.access.revoke(body)),
        "POST /hermes/sessions/:id": command(async (api, id, body) => {
          const scope =
            record(body) && ("identity" in body || "profile" in body)
              ? await scopeDigest(body)
              : await api.idempotency.scope()
          return api.sessions.seed(scope, id, body)
        }),
        "POST /hermes/jobs/:id/outcomes": command((api, id, body) => api.jobs.enqueue(id, body)),
      }
    },
    create: ({ sqlite, namespace, clock }) =>
      new HermesAPI({ sqlite, namespace, now: clock.now, fixtures: options.fixtures ?? {} }),
  })
  return runtime
}
