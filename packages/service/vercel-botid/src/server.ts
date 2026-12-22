/// <reference types="node" />
import { type Listening, listen, type ServeTarget } from "@crvouga/emulates-adapter-node"
import {
  createRuntime,
  type VercelBotIdRuntime,
  type VercelBotIdRuntimeOptions,
} from "./runtime.js"

export const DEFAULT_PORT = 12236

export type VercelBotIdServerOptions = VercelBotIdRuntimeOptions & {
  port?: number
  host?: string
}

export type VercelBotIdServer = Listening & { runtime: VercelBotIdRuntime }

export const createServer = async (
  options: VercelBotIdServerOptions = {},
): Promise<VercelBotIdServer> => {
  const { port, host, ...rest } = options
  const runtime = createRuntime(rest)
  const server = await listen(runtime, { port: port ?? 0, ...(host === undefined ? {} : { host }) })
  return { ...server, runtime }
}

export const serveTarget: ServeTarget = {
  name: "vercel-botid",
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
  banner: (url) => [
    `Point botid at this emulator with OVERRIDE_BOTID_SERVER_URL=${url}`,
    "Send any non-empty x-vercel-oidc-token header on POST /v1/is-bot?v=3.",
  ],
}
