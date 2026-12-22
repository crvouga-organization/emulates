/// <reference types="node" />
import { type Listening, listen, type ServeTarget } from "@crvouga/emulates-adapter-node"
import {
  createRuntime,
  type GoogleTagManagerRuntime,
  type GoogleTagManagerRuntimeOptions,
  parseBootSettings,
} from "./runtime.js"
import type { GoogleTagManagerSettings } from "./types.js"

/** Port `emulates-google-tag-manager serve` listens on when none is given. */
export const DEFAULT_PORT = 8950

export type GoogleTagManagerServerOptions = GoogleTagManagerRuntimeOptions & {
  port?: number
  host?: string
}

export type GoogleTagManagerServer = Listening & { runtime: GoogleTagManagerRuntime }

export const createServer = async (
  options: GoogleTagManagerServerOptions = {},
): Promise<GoogleTagManagerServer> => {
  const { port, host, ...rest } = options
  const runtime = createRuntime(rest)
  const server = await listen(runtime, {
    port: port ?? 0,
    ...(host === undefined ? {} : { host }),
  })
  return { ...server, runtime }
}

export const serveTarget: ServeTarget = {
  name: "google-tag-manager",
  defaultPort: DEFAULT_PORT,
  parseSettings: (settings) => parseBootSettings(settings),
  options: {},
  create: (_values, { adminControls, adminKey, adminPrefix, onLog, seed, settings }) => {
    const boot = settings as GoogleTagManagerSettings | undefined
    return createRuntime({
      ...(boot ? { settings: boot } : {}),
      ...(adminControls === undefined ? {} : { adminControls }),
      ...(adminKey === undefined ? {} : { adminKey }),
      ...(adminPrefix === undefined ? {} : { adminPrefix }),
      ...(onLog === undefined ? {} : { onLog }),
      ...(seed === undefined ? {} : { seed }),
    })
  },
  banner: () => [
    "Route www.googletagmanager.com here (GET /gtm.js?id=GTM-DEMO01, GET /ns.html?id=GTM-DEMO01).",
    "Manage containers via /__admin/containers and inspect pushes via /__admin/pushes and /__admin/consent.",
  ],
}
