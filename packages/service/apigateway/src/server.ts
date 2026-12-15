/// <reference types="node" />
import { type Listening, listen, type ServeTarget } from "@crvouga/emulates-adapter-node"
import { httpLambdaInvoker } from "./lambda-http.js"
import { createRuntime, type Runtime, type RuntimeOptions } from "./runtime.js"
export const DEFAULT_PORT = 8927
export type ServerOptions = RuntimeOptions & { port?: number; host?: string }
export const createServer = async (
  options: ServerOptions = {},
): Promise<Listening & { runtime: Runtime }> => {
  const { port, host, ...rest } = options
  const runtime = createRuntime(rest)
  return { ...(await listen(runtime, { port: port ?? 0, ...(host ? { host } : {}) })), runtime }
}
const text = (value: string | boolean | undefined) =>
  typeof value === "string" && value.length ? value : undefined
export const serveTarget: ServeTarget = {
  name: "apigateway",
  defaultPort: DEFAULT_PORT,
  options: {
    "lambda-endpoint": {
      type: "string",
      value: "<url>",
      description:
        "Dispatch AWS_PROXY integrations to this Lambda emulator over HTTP (env EMULATES_LAMBDA_ENDPOINT)",
    },
  },
  create: (values, common) => {
    const lambdaEndpoint =
      text(values["lambda-endpoint"]) ?? text(process.env.EMULATES_LAMBDA_ENDPOINT)
    return createRuntime({
      ...(common.adminPrefix !== undefined ? { adminPrefix: common.adminPrefix } : {}),
      ...(common.adminKey !== undefined ? { adminKey: common.adminKey } : {}),
      ...(common.adminControls !== undefined ? { adminControls: common.adminControls } : {}),
      ...(common.seed !== undefined ? { seed: common.seed } : {}),
      ...(common.onLog ? { onLog: common.onLog } : {}),
      ...(lambdaEndpoint ? { invokeLambda: httpLambdaInvoker(lambdaEndpoint) } : {}),
    })
  },
  banner: () => ["Point the AWS SDK endpoint at this server"],
}
