/// <reference types="node" />
import { type Listening, listen, type ServeTarget } from "@crvouga/emulates-adapter-node"
import {
  createRuntime,
  type EmbedsRuntime,
  type EmbedsRuntimeOptions,
  parseBootSettings,
} from "./runtime.js"
import type { EmbedsSettings } from "./types.js"

/** Port `emulates-embeds serve` listens on when none is given. */
export const DEFAULT_PORT = 8949

export type EmbedsServerOptions = EmbedsRuntimeOptions & {
  port?: number
  host?: string
}

export type EmbedsServer = Listening & { runtime: EmbedsRuntime }

export const createServer = async (options: EmbedsServerOptions = {}): Promise<EmbedsServer> => {
  const { port, host, ...rest } = options
  const runtime = createRuntime(rest)
  const server = await listen(runtime, {
    port: port ?? 0,
    ...(host === undefined ? {} : { host }),
  })
  return { ...server, runtime }
}

export const serveTarget: ServeTarget = {
  name: "embeds",
  defaultPort: DEFAULT_PORT,
  parseSettings: (settings) => parseBootSettings(settings),
  options: {
    "no-defaults": {
      type: "boolean",
      description:
        "Start without the seeded example embeds (/embed/badge.svg, widget.html, widget.js)",
    },
  },
  create: (values, { adminControls, adminKey, adminPrefix, onLog, seed, settings }) => {
    const boot = settings as EmbedsSettings | undefined
    const noDefaults = values["no-defaults"] === true
    const mergedSettings: EmbedsSettings | undefined =
      boot || noDefaults
        ? {
            ...boot,
            ...(noDefaults ? { seedDefaults: false } : {}),
          }
        : undefined
    return createRuntime({
      ...(mergedSettings ? { settings: mergedSettings } : {}),
      ...(adminControls === undefined ? {} : { adminControls }),
      ...(adminKey === undefined ? {} : { adminKey }),
      ...(adminPrefix === undefined ? {} : { adminPrefix }),
      ...(onLog === undefined ? {} : { onLog }),
      ...(seed === undefined ? {} : { seed }),
    })
  },
  banner: () => [
    "Route third-party embed hosts here. Seeded defaults: /embed/badge.svg, /embed/badge.png, /embed/widget.html, /embed/widget.js.",
    "Configure embeds per namespace via PUT /__admin/embeds and inspect hits at GET /__admin/embed-requests.",
  ],
}
