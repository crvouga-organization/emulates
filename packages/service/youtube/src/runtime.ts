import {
  type Clock,
  createRuntime as createServiceRuntime,
  type FaultPreset,
  jsonRes,
  type MockControls,
  type RequestLog,
  type ServiceRuntime,
} from "@crvouga/emulates-service"
import type { SqliteClient } from "@crvouga/emulates-sqlite"
import { CORPUS, channels, videos } from "./catalog.js"
import { document } from "./generated/openapi.js"
import { YOUTUBE_NAMESPACE, YoutubeAPI, youtubeKey } from "./index.js"

const googleBody = (code: number, reason: string, domain: string, message: string) => ({
  error: { code, message, errors: [{ message, domain, reason }] },
})
export const YOUTUBE_PRESETS: Record<string, FaultPreset> = {
  quota_exceeded: {
    description: "Daily quota spent (403 quotaExceeded)",
    rules: [
      {
        status: 403,
        body: googleBody(
          403,
          "quotaExceeded",
          "youtube.quota",
          'The request cannot be completed because you have exceeded your <a href="/youtube/v3/getting-started#quota">quota</a>.',
        ),
      },
    ],
  },
  key_invalid: {
    description: "API key rejected (400 keyInvalid)",
    rules: [
      {
        status: 400,
        body: googleBody(
          400,
          "keyInvalid",
          "usageLimits",
          "API key not valid. Please pass a valid API key.",
        ),
      },
    ],
  },
  rate_limited: {
    description: "Per-user rate limit (403 rateLimitExceeded)",
    rules: [
      {
        status: 403,
        body: googleBody(
          403,
          "rateLimitExceeded",
          "usageLimits",
          "The request cannot be completed because you have exceeded the rate limit.",
        ),
      },
    ],
  },
  server_error: {
    description: "Backend error",
    rules: [{ status: 500, body: googleBody(500, "backendError", "global", "Backend Error") }],
  },
  connection_drop: { description: "Connection closes before response", rules: [{ drop: true }] },
}
export type YoutubeRuntimeOptions = {
  sqlite?: SqliteClient
  clock?: Clock | Pick<Clock, "now">
  seed?: string | number
  adminPrefix?: string
  adminKey?: string
  /** Admin controls to boot with: clock, latency, faults, seed, a starting snapshot. */
  adminControls?: MockControls
  onLog?: (entry: RequestLog) => void
  /** Accepted API keys. Default: `["mock_youtube_key"]`. */
  apiKeys?: string[]
  /** Units each namespace may spend per Pacific-time day; `null` (default) never runs out. */
  dailyQuota?: number | null
  /** Persist daily usage counts even when `dailyQuota` is `null`. Default `true`. */
  trackQuota?: boolean
}
export type YoutubeRuntime = ServiceRuntime<YoutubeAPI>
const quotaUpdate = (body: unknown): { limit?: number | null; used?: number } | string => {
  if (typeof body !== "object" || body === null) return "body must be an object"
  const { limit, used } = body as { limit?: unknown; used?: unknown }
  if (limit !== undefined && limit !== null && !(Number.isInteger(limit) && Number(limit) >= 0))
    return "limit must be a non-negative integer or null"
  if (used !== undefined && !(Number.isInteger(used) && Number(used) >= 0))
    return "used must be a non-negative integer"
  return {
    ...(limit !== undefined ? { limit: limit as number | null } : {}),
    ...(used !== undefined ? { used: used as number } : {}),
  }
}
export const createRuntime = (options: YoutubeRuntimeOptions = {}): YoutubeRuntime =>
  createServiceRuntime({
    name: YOUTUBE_NAMESPACE,
    document,
    presets: YOUTUBE_PRESETS,
    credential: youtubeKey,
    describe: () => ({
      corpus: {
        seed: CORPUS.seed,
        tmdbSeed: CORPUS.tmdbSeed,
        videos: videos.length,
        channels: channels.length,
      },
    }),
    ...(options.sqlite ? { sqlite: options.sqlite } : {}),
    ...(options.clock ? { clock: options.clock } : {}),
    ...(options.seed !== undefined ? { seed: options.seed } : {}),
    ...(options.adminPrefix ? { adminPrefix: options.adminPrefix } : {}),
    ...(options.adminKey ? { adminKey: options.adminKey } : {}),
    ...(options.adminControls !== undefined ? { adminControls: options.adminControls } : {}),
    ...(options.onLog ? { onLog: options.onLog } : {}),
    create: ({ sqlite, namespace, publicNamespace, adminPrefix, clock }) =>
      new YoutubeAPI({
        sqlite,
        namespace,
        publicNamespace,
        adminPrefix,
        now: clock.now,
        ...(options.apiKeys ? { apiKeys: options.apiKeys } : {}),
        ...(options.dailyQuota !== undefined ? { dailyQuota: options.dailyQuota } : {}),
        ...(options.trackQuota !== undefined ? { trackQuota: options.trackQuota } : {}),
      }),
    admin: (runtime) => ({
      "GET /quota": ({ namespace }) => jsonRes(200, runtime.instance(namespace).quota()),
      "PUT /quota": ({ namespace, body }) => {
        const update = quotaUpdate(body)
        return typeof update === "string"
          ? jsonRes(400, { error: update })
          : jsonRes(200, runtime.instance(namespace).setQuota(update))
      },
    }),
  })
