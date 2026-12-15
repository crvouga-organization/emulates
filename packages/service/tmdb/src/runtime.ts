import {
  type Clock,
  createRuntime as createServiceRuntime,
  type FaultPreset,
  type MockControls,
  type RequestLog,
  type ServiceRuntime,
} from "@crvouga/emulates-service"
import type { SqliteClient } from "@crvouga/emulates-sqlite"
import { CORPUS, movies, people, shows } from "./catalog.js"
import { document } from "./generated/openapi.js"
import { TMDB_NAMESPACE, TmdbAPI, tmdbCredential } from "./index.js"

const envelope = (code: number, message: string) => ({
  success: false,
  status_code: code,
  status_message: message,
})
export const TMDB_PRESETS: Record<string, FaultPreset> = {
  unauthorized: {
    description: "Token or API key rejected",
    rules: [
      { status: 401, body: envelope(7, "Invalid API key: You must be granted a valid key.") },
    ],
  },
  suspended_key: {
    description: "API key suspended",
    rules: [
      {
        status: 401,
        body: envelope(10, "Suspended API key: Access to your account has been suspended."),
      },
    ],
  },
  rate_limited: {
    description: "Request count over the limit",
    rules: [
      {
        status: 429,
        body: envelope(25, "Your request count (#) is over the allowed limit of (40)."),
        headers: { "retry-after": "1" },
      },
    ],
  },
  maintenance: {
    description: "API undergoing maintenance",
    rules: [
      {
        status: 503,
        body: envelope(46, "The API is undergoing maintenance. Try again later."),
      },
    ],
  },
  server_error: {
    description: "Internal error",
    rules: [
      {
        status: 500,
        body: envelope(11, "Internal error: Something went wrong, contact TMDB."),
      },
    ],
  },
  connection_drop: { description: "Connection closes before response", rules: [{ drop: true }] },
}
export type TmdbRuntimeOptions = {
  sqlite?: SqliteClient
  clock?: Clock | Pick<Clock, "now">
  seed?: string | number
  adminPrefix?: string
  adminKey?: string
  /** Admin controls to boot with: clock, latency, faults, seed, a starting snapshot. */
  adminControls?: MockControls
  onLog?: (entry: RequestLog) => void
  /** Accepted v4 read access tokens and v3 API keys. Default: `["mock_tmdb_token"]`. */
  apiKeys?: string[]
}
export type TmdbRuntime = ServiceRuntime<TmdbAPI>
export const createRuntime = (options: TmdbRuntimeOptions = {}): TmdbRuntime =>
  createServiceRuntime({
    name: TMDB_NAMESPACE,
    document,
    presets: TMDB_PRESETS,
    credential: tmdbCredential,
    describe: () => ({
      corpus: {
        seed: CORPUS.seed,
        movies: movies.length,
        people: people.length,
        tv: shows.length,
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
      new TmdbAPI({
        sqlite,
        namespace,
        publicNamespace,
        adminPrefix,
        now: clock.now,
        ...(options.apiKeys ? { apiKeys: options.apiKeys } : {}),
      }),
  })
