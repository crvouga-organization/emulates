/// <reference types="node" />
import { type Listening, listen, type ServeTarget } from "@crvouga/emulates-adapter-node"
import { httpLambdaInvoker, httpSqsSender } from "./http-dispatch.js"
import {
  createRuntime,
  type StepFunctionsRuntime,
  type StepFunctionsRuntimeOptions,
} from "./runtime.js"
export const DEFAULT_PORT = 8816
export type StepFunctionsServerOptions = StepFunctionsRuntimeOptions & {
  port?: number
  host?: string
}
export const createServer = async (
  options: StepFunctionsServerOptions = {},
): Promise<Listening & { runtime: StepFunctionsRuntime }> => {
  const { port, host, ...rest } = options
  const runtime = createRuntime(rest)
  return { ...(await listen(runtime, { port: port ?? 0, ...(host ? { host } : {}) })), runtime }
}
const text = (value: string | boolean | undefined) =>
  typeof value === "string" && value.length ? value : undefined

/**
 * The sibling endpoints `serve` dispatches Task states to: `--lambda-endpoint` /
 * `--sqs-endpoint`, else `EMULATES_LAMBDA_ENDPOINT` / `EMULATES_SQS_ENDPOINT`.
 */
export const dispatchEndpoints = (
  values: Record<string, string | boolean | undefined>,
  env: Record<string, string | undefined> = process.env,
) => ({
  lambda: text(values["lambda-endpoint"]) ?? text(env.EMULATES_LAMBDA_ENDPOINT),
  sqs: text(values["sqs-endpoint"]) ?? text(env.EMULATES_SQS_ENDPOINT),
})

export const serveTarget: ServeTarget = {
  name: "step-functions",
  defaultPort: DEFAULT_PORT,
  options: {
    "lambda-endpoint": {
      type: "string",
      value: "<url>",
      description:
        "Run Lambda Task states by calling the Lambda API at this URL, e.g. the Lambda emulator (env EMULATES_LAMBDA_ENDPOINT)",
    },
    "sqs-endpoint": {
      type: "string",
      value: "<url>",
      description:
        "Run sqs:sendMessage Task states by calling the SQS API at this URL, e.g. the SQS emulator (env EMULATES_SQS_ENDPOINT)",
    },
  },
  create: (values, common) => {
    const endpoints = dispatchEndpoints(values)
    return createRuntime({
      ...(endpoints.lambda ? { invokeLambda: httpLambdaInvoker(endpoints.lambda) } : {}),
      ...(endpoints.sqs ? { sendSqsMessage: httpSqsSender(endpoints.sqs) } : {}),
      ...(common.adminPrefix !== undefined ? { adminPrefix: common.adminPrefix } : {}),
      ...(common.adminKey !== undefined ? { adminKey: common.adminKey } : {}),
      ...(common.adminControls !== undefined ? { adminControls: common.adminControls } : {}),
      ...(common.seed !== undefined ? { seed: common.seed } : {}),
      ...(common.onLog ? { onLog: common.onLog } : {}),
    })
  },
  banner: () => [
    "Point SFNClient endpoint at this URL",
    "admin: register state machines and transition executions",
    "Task dispatch: --lambda-endpoint / --sqs-endpoint (env EMULATES_LAMBDA_ENDPOINT / EMULATES_SQS_ENDPOINT)",
  ],
}
