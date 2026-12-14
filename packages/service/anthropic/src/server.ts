import { type Listening, listen, type ServeTarget } from "@crvouga/mockingbird-adapter-node"
import { type AnthropicRuntime, type AnthropicRuntimeOptions, createRuntime } from "./index.js"
export const DEFAULT_PORT = 12230
export type AnthropicServerOptions = AnthropicRuntimeOptions & { port?: number; host?: string }
export const createServer = async (
  options: AnthropicServerOptions = {},
): Promise<Listening & { runtime: AnthropicRuntime }> => {
  const { port, host, ...rest } = options
  const runtime = createRuntime(rest)
  return { ...(await listen(runtime, { port: port ?? 0, ...(host ? { host } : {}) })), runtime }
}
export const serveTarget: ServeTarget = {
  name: "anthropic",
  defaultPort: DEFAULT_PORT,
  create: (_values, common) =>
    createRuntime({
      ...(common.adminPrefix !== undefined ? { adminPrefix: common.adminPrefix } : {}),
      ...(common.adminKey !== undefined ? { adminKey: common.adminKey } : {}),
      ...(common.adminControls !== undefined ? { adminControls: common.adminControls } : {}),
      ...(common.seed !== undefined ? { seed: common.seed } : {}),
      ...(common.onLog ? { onLog: common.onLog } : {}),
    }),
}
