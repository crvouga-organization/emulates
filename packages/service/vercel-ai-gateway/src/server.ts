/// <reference types="node" />
import { type Listening, listen, type ServeTarget } from "@crvouga/emulates-adapter-node"
import {
  createRuntime,
  type VercelAIGatewayRuntime,
  type VercelAIGatewayRuntimeOptions,
} from "./runtime.js"
import { DEFAULT_API_KEY } from "./state.js"

export const DEFAULT_PORT = 8948

export type VercelAIGatewayServerOptions = VercelAIGatewayRuntimeOptions & {
  port?: number
  host?: string
}

export type VercelAIGatewayServer = Listening & {
  runtime: VercelAIGatewayRuntime
}

export const createServer = async (
  options: VercelAIGatewayServerOptions = {},
): Promise<VercelAIGatewayServer> => {
  const { port, host, ...rest } = options
  const runtime = createRuntime(rest)
  const server = await listen(runtime, {
    port: port ?? 0,
    ...(host === undefined ? {} : { host }),
  })
  return { ...server, runtime }
}

export const serveTarget: ServeTarget = {
  name: "vercel-ai-gateway",
  defaultPort: DEFAULT_PORT,
  options: {},
  create: (_values, { adminControls, adminKey, adminPrefix, onLog, seed }) =>
    createRuntime({
      ...(adminControls === undefined ? {} : { adminControls }),
      ...(adminKey === undefined ? {} : { adminKey }),
      ...(adminPrefix === undefined ? {} : { adminPrefix }),
      ...(onLog === undefined ? {} : { onLog }),
      ...(seed === undefined ? {} : { seed }),
    }),
  banner: () => [`Local Vercel AI Gateway emulator. Use Authorization: Bearer ${DEFAULT_API_KEY}.`],
}
