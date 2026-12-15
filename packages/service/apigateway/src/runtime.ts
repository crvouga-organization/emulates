import {
  type AdminRoutes,
  AwsError,
  type Clock,
  type MockControls,
  type RequestLog,
  type ServiceRuntime,
  createRuntime as serviceRuntime,
  sigV4AccessKeyId,
} from "@crvouga/emulates-service"
import type { SqliteClient } from "@crvouga/emulates-sqlite"
import { document } from "./generated/openapi.js"
import { ApigatewayAPI } from "./index.js"
import type { InvokeLambda, RestApiSpec } from "./model.js"

export type RuntimeOptions = {
  sqlite?: SqliteClient
  clock?: Clock | Pick<Clock, "now">
  seed?: number | string
  region?: string
  accountId?: string
  adminPrefix?: string
  adminKey?: string
  /** Admin controls to boot with: clock, latency, faults, seed, a starting snapshot. */
  adminControls?: MockControls
  onLog?: (entry: RequestLog) => void
  /**
   * Dispatches `AWS_PROXY` integrations. Pass the Lambda emulator's `lambdaInvoker(runtime)`.
   * Without it a proxied request answers 500 `{"message":"Internal server error"}` with an
   * `x-emulates-reason` header naming this option; it never fabricates a success.
   */
  invokeLambda?: InvokeLambda
}
export type Runtime = ServiceRuntime<ApigatewayAPI>

const problem = (status: number, message: string) =>
  Response.json({ error: { type: "emulates_admin", message } }, { status })

const admin = (runtime: Runtime): AdminRoutes => ({
  "GET /rest-apis": ({ namespace }) => {
    const api = runtime.instance(namespace)
    return Response.json({
      restApis: api.restApis.list({ order: "oldest" }).map(({ value }) => ({
        ...value,
        stages: api.stages
          .list({ order: "oldest", where: (stage) => stage.restApiId === value.id })
          .map(({ value: stage }) => ({
            stageName: stage.stageName,
            deploymentId: stage.deploymentId,
            invokePath: `/restapis/${value.id}/${stage.stageName}/_user_request_`,
          })),
      })),
    })
  },
  "POST /rest-apis": ({ namespace, body }) => {
    try {
      return Response.json(runtime.instance(namespace).registerApi(body as RestApiSpec), {
        status: 201,
      })
    } catch (error) {
      if (error instanceof AwsError) return problem(400, `${error.code}: ${error.message}`)
      throw error
    }
  },
})

export const createRuntime = (options: RuntimeOptions = {}): Runtime =>
  serviceRuntime({
    name: "apigateway",
    document,
    credential: sigV4AccessKeyId,
    ...(options.sqlite ? { sqlite: options.sqlite } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.adminPrefix !== undefined ? { adminPrefix: options.adminPrefix } : {}),
    ...(options.adminKey !== undefined ? { adminKey: options.adminKey } : {}),
    ...(options.adminControls !== undefined ? { adminControls: options.adminControls } : {}),
    ...(options.onLog ? { onLog: options.onLog } : {}),
    create: ({ sqlite, namespace, clock }) =>
      new ApigatewayAPI({
        sqlite,
        namespace,
        now: clock.now,
        ...(options.region ? { region: options.region } : {}),
        ...(options.accountId ? { accountId: options.accountId } : {}),
        ...(options.invokeLambda ? { invokeLambda: options.invokeLambda } : {}),
      }),
    admin,
  })
