/// <reference types="node" />
import { type Listening, listen, type ServeTarget } from "@crvouga/emulates-adapter-node"
import type { GoogleFontsSettings } from "./catalog.js"
import {
  createRuntime,
  type GoogleFontsRuntime,
  type GoogleFontsRuntimeOptions,
  parseBootSettings,
} from "./runtime.js"

/** Port `emulates-google-fonts serve` listens on when none is given. */
export const DEFAULT_PORT = 8951

export type GoogleFontsServerOptions = GoogleFontsRuntimeOptions & {
  port?: number
  host?: string
}

export type GoogleFontsServer = Listening & { runtime: GoogleFontsRuntime }

export const createServer = async (
  options: GoogleFontsServerOptions = {},
): Promise<GoogleFontsServer> => {
  const { port, host, ...rest } = options
  const runtime = createRuntime(rest)
  const server = await listen(runtime, {
    port: port ?? 0,
    ...(host === undefined ? {} : { host }),
  })
  return { ...server, runtime }
}

export const serveTarget: ServeTarget = {
  name: "google-fonts",
  defaultPort: DEFAULT_PORT,
  parseSettings: (settings) => parseBootSettings(settings),
  options: {
    "allow-stand-ins": {
      type: "boolean",
      description: "Serve stand-in fonts for unknown font family names instead of returning 400",
    },
  },
  create: (values, { adminControls, adminKey, adminPrefix, onLog, seed, settings }) => {
    const boot = settings as Partial<GoogleFontsSettings> | undefined
    const allowStandIns = values["allow-stand-ins"] === true ? true : undefined
    const mergedSettings: Partial<GoogleFontsSettings> | undefined =
      boot || allowStandIns !== undefined
        ? {
            ...boot,
            ...(allowStandIns !== undefined ? { allowStandIns } : {}),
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
    "Route fonts.googleapis.com and fonts.gstatic.com here (GET /css2, GET /css, GET /s/{family}/{version}/{file}).",
    'Toggle stand-in mode with PUT /__admin/settings {"allowStandIns": true} or --allow-stand-ins.',
  ],
}
