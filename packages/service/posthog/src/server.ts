/// <reference types="node" />
import { existsSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import { dirname, join } from "node:path"
import { type Listening, listen, type ServeTarget } from "@crvouga/emulates-adapter-node"
import { ACME_FLAG_STATE } from "./flag-state-fixture.js"
import { parseFlagImport } from "./import.js"
import { createRuntime, type PostHogRuntime, type PostHogRuntimeOptions } from "./runtime.js"
import { isStaticScript } from "./static-scripts.js"

/** Port `emulates-posthog serve` listens on when none is given. */
export const DEFAULT_PORT = 8795

/**
 * Create a `readStaticAsset` resolver that serves real `posthog-js/dist/*.js` files from
 * `distDir` (or the installed `posthog-js` package when omitted). Missing files return
 * `undefined` so the emulator falls back to its built-in stub.
 */
export const posthogDistAssets = (distDir?: string): ((filename: string) => string | undefined) => {
  let resolvedDir = distDir
  if (!resolvedDir) {
    try {
      const require = createRequire(import.meta.url)
      resolvedDir = join(dirname(require.resolve("posthog-js/package.json")), "dist")
    } catch {
      return () => undefined
    }
  }
  const cache = new Map<string, string | undefined>()
  return (filename: string) => {
    if (!isStaticScript(filename)) return undefined
    if (cache.has(filename)) return cache.get(filename)
    const fullPath = join(resolvedDir, filename)
    const content = existsSync(fullPath) ? readFileSync(fullPath, "utf8") : undefined
    cache.set(filename, content)
    return content
  }
}

export type PostHogServerOptions = PostHogRuntimeOptions & {
  /** Default `0`: the OS picks a free port. */
  port?: number
  /** Default `127.0.0.1`. */
  host?: string
  /** Serve real files from an installed `posthog-js/dist` when available. */
  usePostHogJsDist?: boolean
  /** Serve static scripts from this directory instead of the built-in stubs. */
  staticAssetsDir?: string
}

export type PostHogServer = Listening & { runtime: PostHogRuntime }

/** Serve the PostHog mock over `node:http`. */
export const createServer = async (options: PostHogServerOptions = {}): Promise<PostHogServer> => {
  const { port, host, usePostHogJsDist, staticAssetsDir, readStaticAsset, ...rest } = options
  const assetReader =
    readStaticAsset ??
    (staticAssetsDir
      ? posthogDistAssets(staticAssetsDir)
      : usePostHogJsDist
        ? posthogDistAssets()
        : undefined)
  const runtime = createRuntime({
    ...rest,
    ...(assetReader ? { readStaticAsset: assetReader } : {}),
  })
  const listening = await listen(runtime, {
    port: port ?? 0,
    ...(host !== undefined ? { host } : {}),
  })
  return { ...listening, runtime }
}

const text = (value: string | boolean | undefined) =>
  typeof value === "string" ? value : undefined

/** How `serve` (and `serve --config`) builds the PostHog mock from flags. */
export const serveTarget: ServeTarget = {
  name: "posthog",
  defaultPort: DEFAULT_PORT,
  options: {
    "import-flags": {
      type: "string",
      value: "<dev|prod>",
      description: "Seed every namespace from the synthetic member-app example",
    },
    "import-flags-file": {
      type: "string",
      value: "<path>",
      description: "Seed every namespace from a JSON flag snapshot",
    },
    "session-recording": {
      type: "boolean",
      description: "Advertise session recording ({endpoint: /s/}) in remote config",
    },
    "posthog-js-dist": {
      type: "boolean",
      description: "Serve static scripts from an installed posthog-js/dist when available",
    },
    "static-assets-dir": {
      type: "string",
      value: "<dir>",
      description: "Serve static scripts from a local directory instead of built-in stubs",
    },
  },
  create: (values, common) => {
    const env = text(values["import-flags"])
    if (env !== undefined && env !== "dev" && env !== "prod") {
      throw new Error('--import-flags must be "dev" or "prod"')
    }
    const file = text(values["import-flags-file"])
    const staticAssetsDir = text(values["static-assets-dir"])
    const readStaticAsset = staticAssetsDir
      ? posthogDistAssets(staticAssetsDir)
      : values["posthog-js-dist"] === true
        ? posthogDistAssets()
        : undefined
    const snapshot: unknown = file
      ? JSON.parse(readFileSync(file, "utf8"))
      : env
        ? ACME_FLAG_STATE
        : undefined
    const report = file || env ? parseFlagImport(snapshot, { env: env ?? "dev" }) : undefined
    if (report && "detail" in report) throw new Error(`${report.attr}: ${report.detail}`)
    if (report?.unmodelled.length) {
      console.warn("PostHog snapshot contains unsupported filters", report.unmodelled)
    }
    return createRuntime({
      ...(report ? { flags: report.specs } : {}),
      ...(file
        ? {
            readFlagSnapshot: (name: string) => {
              if (name !== file) throw new Error("unknown snapshot")
              return JSON.parse(readFileSync(file, "utf8")) as unknown
            },
          }
        : {}),
      ...(readStaticAsset ? { readStaticAsset } : {}),
      ...(values["session-recording"] === true ? { settings: { sessionRecording: true } } : {}),
      ...(common.adminPrefix !== undefined ? { adminPrefix: common.adminPrefix } : {}),
      ...(common.adminKey !== undefined ? { adminKey: common.adminKey } : {}),
      ...(common.adminControls !== undefined ? { adminControls: common.adminControls } : {}),
      ...(common.seed !== undefined ? { seed: common.seed } : {}),
      ...(common.onLog ? { onLog: common.onLog } : {}),
    })
  },
  banner: () => [
    "point POSTHOG_HOST / NEXT_PUBLIC_POSTHOG_HOST here; set flags with PUT /__admin/flags/<key>",
    "namespaces: /__admin/ns/<name> host prefix, x-emulates-namespace, or PUT /__admin/credentials {<phc_token>: <ns>}",
  ],
}
