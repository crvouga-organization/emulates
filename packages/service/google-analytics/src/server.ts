/// <reference types="node" />
import { type Listening, listen, type ServeTarget } from "@crvouga/emulates-adapter-node"
import {
  createRuntime,
  type GoogleAnalyticsRuntime,
  type GoogleAnalyticsRuntimeOptions,
} from "./runtime.js"

export const DEFAULT_PORT = 12237
export type GoogleAnalyticsServerOptions = GoogleAnalyticsRuntimeOptions & {
  port?: number
  host?: string
}
export type GoogleAnalyticsServer = Listening & { runtime: GoogleAnalyticsRuntime }

export const createServer = async (
  options: GoogleAnalyticsServerOptions = {},
): Promise<GoogleAnalyticsServer> => {
  const { port, host, ...rest } = options
  const runtime = createRuntime(rest)
  const server = await listen(runtime, { port: port ?? 0, ...(host === undefined ? {} : { host }) })
  return { ...server, runtime }
}

export const serveTarget: ServeTarget = {
  name: "google-analytics",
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
  banner: () => [
    "Local GA4 & Google Ads tag emulator. Inspect hits at GET /__admin/events and GET /__admin/conversions.",
  ],
}
