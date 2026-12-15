import { expect, test } from "bun:test"
import { ParityError, parity } from "@crvouga/emulates-parity"
import { fcParameters } from "@crvouga/emulates-testing"
import { document, supportedOperationIds, YoutubeAPI } from "./src/index.js"

const baseUrl = "https://youtube.test",
  now = () => Date.UTC(2026, 11, 15),
  headers = () => ({ "x-goog-api-key": "mock_youtube_key" })
test(
  "every parity-enabled operation agrees between independent instances",
  async () => {
    const reference = new YoutubeAPI({ now }),
      params = fcParameters(process.env)
    const report = await parity({
      provider: "youtube",
      spec: document,
      real: {
        baseUrl,
        allowedHosts: ["youtube.test"],
        headers,
        fetch: (request) => reference.fetch(request),
      },
      mock: { baseUrl, headers, create: () => new YoutubeAPI({ now }) },
      cleanup: () => reference.reset(),
      includeUnsafe: true,
      numRuns: params.numRuns ?? 30,
      maxCommands: 20,
      latencyToleranceMs: 1000,
      ...(params.seed === undefined ? {} : { seed: params.seed }),
      sleep: async () => {},
      log: () => {},
    })
    expect(Object.keys(report.exercised).sort()).toEqual(
      supportedOperationIds.filter((id) => !id.endsWith("Thumbnail")).sort(),
    )
  },
  { timeout: 60_000 },
)
test(
  "an incorrect search response is caught",
  async () => {
    const reference = new YoutubeAPI({ now })
    await expect(
      parity({
        provider: "youtube",
        spec: document,
        real: {
          baseUrl,
          allowedHosts: ["youtube.test"],
          headers,
          fetch: (request) => reference.fetch(request),
        },
        mock: {
          baseUrl,
          headers,
          create: () => ({ fetch: async () => Response.json({ unexpected: true }) }),
        },
        only: ["SearchList"],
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
