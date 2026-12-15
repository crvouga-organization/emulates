import { expect, test } from "bun:test"
import { ParityError, parity } from "@crvouga/emulates-parity"
import { fcParameters } from "@crvouga/emulates-testing"
import { document, supportedOperationIds, TmdbAPI } from "./src/index.js"

const baseUrl = "https://tmdb.test",
  now = () => Date.UTC(2026, 11, 15),
  headers = () => ({ authorization: "Bearer mock_tmdb_token" })
test(
  "every parity-enabled operation agrees between independent instances",
  async () => {
    const reference = new TmdbAPI({ now }),
      params = fcParameters(process.env)
    const report = await parity({
      provider: "tmdb",
      spec: document,
      real: {
        baseUrl,
        allowedHosts: ["tmdb.test"],
        headers,
        fetch: (request) => reference.fetch(request),
      },
      mock: { baseUrl, headers, create: () => new TmdbAPI({ now }) },
      cleanup: () => reference.reset(),
      includeUnsafe: true,
      numRuns: params.numRuns ?? 30,
      maxCommands: 25,
      latencyToleranceMs: 1000,
      ...(params.seed === undefined ? {} : { seed: params.seed }),
      sleep: async () => {},
      log: () => {},
    })
    expect(Object.keys(report.exercised).sort()).toEqual(
      supportedOperationIds.filter((id) => id !== "GetImage").sort(),
    )
  },
  { timeout: 60_000 },
)
test(
  "an incorrect search response is caught",
  async () => {
    const reference = new TmdbAPI({ now })
    await expect(
      parity({
        provider: "tmdb",
        spec: document,
        real: {
          baseUrl,
          allowedHosts: ["tmdb.test"],
          headers,
          fetch: (request) => reference.fetch(request),
        },
        mock: {
          baseUrl,
          headers,
          create: () => ({ fetch: async () => Response.json({ unexpected: true }) }),
        },
        only: ["SearchMovie"],
        numRuns: 5,
        maxCommands: 2,
        latencyToleranceMs: 1000,
        seed: 42,
        sleep: async () => {},
        log: () => {},
      }),
    ).rejects.toBeInstanceOf(ParityError)
  },
  { timeout: 60_000 },
)
