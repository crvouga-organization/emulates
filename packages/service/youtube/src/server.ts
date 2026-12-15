/// <reference types="node" />
import { type Listening, listen, type ServeTarget } from "@crvouga/emulates-adapter-node"
import { createRuntime, type YoutubeRuntime, type YoutubeRuntimeOptions } from "./runtime.js"
export const DEFAULT_PORT = 12127
export type YoutubeServerOptions = YoutubeRuntimeOptions & { port?: number; host?: string }
export type YoutubeServer = Listening & { runtime: YoutubeRuntime }
export const createServer = async (options: YoutubeServerOptions = {}): Promise<YoutubeServer> => {
  const { port, host, ...rest } = options
  const runtime = createRuntime(rest)
  const listening = await listen(runtime, { port: port ?? 0, ...(host ? { host } : {}) })
  return { ...listening, runtime }
}
export const serveTarget: ServeTarget = {
  name: "youtube",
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
    "auth: ?key=mock_youtube_key (or x-goog-api-key)",
    "search: GET /youtube/v3/search?part=snippet&type=video&q=official+trailer",
    "quota: GET|PUT /__admin/quota",
  ],
}
