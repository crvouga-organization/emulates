import type { FetchAPI } from "@crvouga/mockingbird-core"
import {
  type APIOptions,
  annotateResponse,
  bootSqlite,
  createService,
  DroppedConnectionError,
  defineOperations,
  faultEffect,
  forwardRequestContext,
  jsonRes,
  markMutationAccepted,
  type OperationContext,
  type Service,
} from "@crvouga/mockingbird-service"
import type { SqliteClient } from "@crvouga/mockingbird-sqlite"
import { Hono } from "hono"
import { document, type SupportedOperationId } from "./generated/openapi.js"
import { HermesIdempotency, strip } from "./idempotency.js"
import { HermesError, HermesRuns, unsupported } from "./runs.js"

export type { OperationId, SupportedOperationId } from "./generated/openapi.js"
export { document, operationIds, supportedOperationIds } from "./generated/openapi.js"
export type { RunRecord, RunStatus, RunUsage } from "./runs.js"
export type { HermesRuntime, HermesRuntimeOptions } from "./runtime.js"
export { createRuntime } from "./runtime.js"
export const HERMES_NAMESPACE = "hermes"

import { FixtureAccess, type HermesFixtures, SessionFixtures } from "./fixtures.js"
import { JobFixtures } from "./jobs.js"

export type { HermesFixtures } from "./fixtures.js"
export type HermesAPIOptions = APIOptions & { fixtures?: HermesFixtures }
function accepted(request: Request) {
  markMutationAccepted(request)
  if (faultEffect(request, "hermes.accepted_drop")) throw new DroppedConnectionError()
}

export class HermesAPI implements FetchAPI {
  readonly jobs: JobFixtures
  readonly sessions: SessionFixtures
  readonly access: FixtureAccess
  readonly app: Hono
  readonly sqlite: SqliteClient
  readonly namespace: string
  readonly runs: HermesRuns
  readonly idempotency: HermesIdempotency
  private readonly service: Service
  constructor(options: HermesAPIOptions = {}) {
    this.sqlite = bootSqlite(options.sqlite)
    this.namespace = options.namespace ?? HERMES_NAMESPACE
    const fixtures = options.fixtures ?? {}
    const profile = fixtures.profile
    const extended = profile === "v0.22.5" || profile === "v2026.9.24"
    const now = options.now ?? Date.now
    this.access = new FixtureAccess(this.sqlite, this.namespace, fixtures)
    this.jobs = new JobFixtures(this.sqlite, this.namespace, now)
    this.sessions = new SessionFixtures(this.sqlite, this.namespace, now)
    this.runs = new HermesRuns(this.sqlite, this.namespace, now, extended)
    this.idempotency = new HermesIdempotency(this.sqlite, this.namespace, this.runs, now, fixtures)
    const scopes = new WeakMap<Request, string>()
    const scope = (request: Request) => scopes.get(request) ?? this.idempotency.scope()
    const control =
      (kind: "approval" | "clarify" | "steer" | "resolve") =>
      async ({ request, params, body }: OperationContext) => {
        if (
          !profile ||
          (kind === "steer" && !extended) ||
          ((kind === "clarify" || kind === "resolve") && profile !== "v0.22.5")
        )
          return unsupported("run control disabled in this fixture profile")
        const result = this.idempotency.control(
          params.run_id ?? "",
          await scope(request),
          kind,
          body.kind === "json" ? body.value : undefined,
        )
        accepted(request)
        return jsonRes(200, result)
      }
    const job = async ({ operation, request, body, params }: OperationContext) => {
      const result = this.jobs.operate(
        await scope(request),
        params.job_id ?? "",
        operation.operationId,
        body.kind === "json" ? body.value : undefined,
      )
      if (request.method !== "GET") accepted(request)
      return jsonRes(200, result)
    }
    this.service = createService({
      before: async ({ request }) => {
        const identity = await this.access.resolve(request)
        if (identity) scopes.set(request, identity)
        return undefined
      },
      document,
      sqlite: this.sqlite,
      namespace: this.namespace,
      now: options.now,
      handlers: defineOperations<SupportedOperationId>({
        RunCreate: async ({ body, request }) => {
          const memoryKey = strip(request.headers.get("X-Hermes-Session-Key") ?? "")
          if (memoryKey.length > 256 || /[\r\n\0]/.test(memoryKey))
            return unsupported("invalid memory-scope headers are outside the current subset")
          const key = strip(request.headers.get("Idempotency-Key") ?? "")
          if (body.kind !== "text") throw new HermesError(400, "Invalid JSON")
          const { run, replayed } = await this.idempotency.submit(
            body.value,
            key,
            memoryKey,
            scopes.get(request),
          )
          if (!replayed) {
            markMutationAccepted(request, { ids: { runId: run.run_id } })
            if (faultEffect(request, "hermes.accepted_drop")) throw new DroppedConnectionError()
          }
          const response = jsonRes(202, {
            run_id: run.run_id,
            status: replayed ? run.status : "started",
            replayed,
          })
          if (replayed) response.headers.set("Idempotency-Replayed", "true")
          if (memoryKey) response.headers.set("X-Hermes-Session-Key", memoryKey)
          return annotateResponse(response, { ids: { runId: run.run_id } })
        },
        RunStop: async ({ params, request }) => {
          const result = await this.idempotency.stop(params.run_id ?? "", scopes.get(request))
          if (result.status === "stopping")
            markMutationAccepted(request, { ids: { runId: result.run_id } })
          return jsonRes(200, result)
        },
        RunGet: async ({ params, request }) =>
          jsonRes(200, await this.idempotency.get(params.run_id ?? "", scopes.get(request))),
        Capabilities: () => jsonRes(200, { features: { run_steer: extended } }),
        RunApproval: control("approval"),
        RunSteer: control("steer"),
        RunClarify: control("clarify"),
        RunResolveUnknown: control("resolve"),
        RunEvents: async ({ request, params }) => {
          if (!profile) return unsupported("enable a fixture profile to stream events")
          return this.idempotency.events.open(
            await this.idempotency.get(params.run_id ?? "", scopes.get(request)),
          )
        },
        SessionList: async ({ request, url }) =>
          jsonRes(200, this.sessions.list(await scope(request), url.searchParams)),
        SessionDelete: async ({ request, params }) => {
          const result = this.sessions.remove(
            await scope(request),
            params.session_id ?? "",
            Boolean(faultEffect(request, "hermes.already_gone")),
          )
          accepted(request)
          return jsonRes(200, result)
        },
        SessionGet: async ({ request, params }) =>
          jsonRes(200, this.sessions.read(await scope(request), params.session_id ?? "")),
        SessionMessages: async ({ request, params, url }) =>
          jsonRes(
            200,
            this.sessions.read(await scope(request), params.session_id ?? "", url.searchParams),
          ),
        JobList: async ({ request, url }) =>
          jsonRes(
            200,
            this.jobs.list(
              await scope(request),
              ["true", "1"].includes(url.searchParams.get("include_disabled")?.toLowerCase() ?? ""),
            ),
          ),
        JobCreate: async ({ request, body }) => {
          const result = this.jobs.create(
            await scope(request),
            body.kind === "json" ? body.value : undefined,
          )
          accepted(request)
          return jsonRes(200, result)
        },
        JobGet: job,
        JobUpdate: job,
        JobDelete: job,
        JobPause: job,
        JobResume: job,
        JobRun: job,
      }),
      notFound: () => jsonRes(404, { message: "page not found" }),
      unsupported: (_request, operation) =>
        jsonRes(501, {
          error: {
            message: `Mockingbird: ${operation.operationId} is not implemented`,
            type: "mockingbird_unsupported",
            param: null,
            code: "operation_not_implemented",
          },
        }),
      onError: (error) => {
        if (error instanceof HermesError) {
          const response = jsonRes(error.status, error.envelope())
          if (error.status === 429) response.headers.set("Retry-After", "1")
          return response
        }
        throw error
      },
    })
    // Keep the Hono entry on the same raw-body-preserving path as Fetch.
    this.app = new Hono().all("*", (c) => this.fetch(c.req.raw))
  }
  fetch(request: Request): Promise<Response> {
    // Preserve raw number lexemes through the shared decoder. The provider
    // parses JSON independently of Content-Type; parsing happens in admission.
    if (request.method === "POST" && new URL(request.url).pathname === "/v1/runs") {
      const headers = new Headers(request.headers)
      headers.set("content-type", "text/plain")
      request = forwardRequestContext(request, new Request(request, { headers }))
    }
    return this.service.fetch(request)
  }
  async reset(): Promise<void> {
    this.idempotency.events.reset()
    await this.service.reset()
  }
}
