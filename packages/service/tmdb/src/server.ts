/// <reference types="node" />
import { type Listening, listen, type ServeTarget } from "@crvouga/emulates-adapter-node"
import { createRuntime, type TmdbRuntime, type TmdbRuntimeOptions } from "./runtime.js"
export const DEFAULT_PORT = 12126
export type TmdbServerOptions = TmdbRuntimeOptions & { port?: number; host?: string }
export type TmdbServer = Listening & { runtime: TmdbRuntime }
export const createServer = async (options: TmdbServerOptions = {}): Promise<TmdbServer> => {
  const { port, host, ...rest } = options
  const runtime = createRuntime(rest)
  const listening = await listen(runtime, { port: port ?? 0, ...(host ? { host } : {}) })
  return { ...listening, runtime }
}
export const serveTarget: ServeTarget = {
  name: "tmdb",
  defaultPort: DEFAULT_PORT,
  options: {},
  create: (_values, common) =>
    createRuntime({
      ...(common.adminPrefix !== undefined ? { adminPrefix: common.adminPrefix } : {}),
      ...(common.adminKey !== undefined ? { adminKey: common.adminKey } : {}),
      ...(common.adminControls !== undefined ? { adminControls: common.adminControls } : {}),
      ...(common.seed !== undefined ? { seed: common.seed } : {}),
      ...(common.onLog ? { onLog: common.onLog } : {}),
    }),
  banner: () => [
    "auth: Authorization: Bearer mock_tmdb_token (or ?api_key=mock_tmdb_token)",
    "search: GET /3/search/movie?query=the",
    "images: GET /3/configuration -> images.secure_base_url",
  ],
}
