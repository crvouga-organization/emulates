/// <reference types="node" />
import { type Listening, listen, type ServeTarget } from "@crvouga/emulates-adapter-node"
import { createRuntime, type UploadPostRuntime, type UploadPostRuntimeOptions } from "./runtime.js"

export const DEFAULT_PORT = 8947
export type UploadPostServerOptions = UploadPostRuntimeOptions & { port?: number; host?: string }
export type UploadPostServer = Listening & { runtime: UploadPostRuntime }

export const createServer = async (
  options: UploadPostServerOptions = {},
): Promise<UploadPostServer> => {
  const { port, host, ...rest } = options
  const runtime = createRuntime(rest)
  const server = await listen(runtime, { port: port ?? 0, ...(host === undefined ? {} : { host }) })
  return { ...server, runtime }
}

export const serveTarget: ServeTarget = {
  name: "upload-post",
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
  banner: () => ["Local scheduling only. Use Authorization: Apikey fake-key and profile demo."],
}
