import { describe, expect, test } from "bun:test"
import { ParityError, parity } from "@crvouga/emulates-parity"
import { fcParameters } from "@crvouga/emulates-testing"
import { document, GoogleTagManagerAPI, supportedOperationIds } from "./src/index.js"

const MOCK_HOST = "gtm.emulates.local"
const baseUrl = `https://${MOCK_HOST}`
const now = () => 1_700_000_000_000

describe("GoogleTagManagerAPI self-parity", () => {
  test(
    "independent instances agree on every random walk and conform to the spec",
    async () => {
      const reference = new GoogleTagManagerAPI({ now })
      const params = fcParameters(process.env)
      const report = await parity({
        provider: "google-tag-manager",
        spec: document,
        real: {
          baseUrl,
          allowedHosts: [MOCK_HOST],
          fetch: (request) => reference.fetch(request),
        },
        mock: {
          create: () => new GoogleTagManagerAPI({ now }),
          baseUrl,
        },
        cleanup: () => reference.reset(),
        includeUnsafe: true,
        numRuns: params.numRuns ?? 25,
        maxCommands: 15,
        latencyToleranceMs: 1_000,
        ...(params.seed === undefined ? {} : { seed: params.seed }),
        env: process.env,
        sleep: async () => {},
        log: () => {},
      })
      expect(report.walks).toBeGreaterThan(0)
      expect(Object.keys(report.exercised).sort()).toEqual([...supportedOperationIds].sort())
    },
    { timeout: 60_000 },
  )

  test(
    "a deliberately divergent instance is caught",
    async () => {
      const reference = new GoogleTagManagerAPI({ now })
      await expect(
        parity({
          provider: "google-tag-manager",
          spec: document,
          real: {
            baseUrl,
            allowedHosts: [MOCK_HOST],
            fetch: (request) => reference.fetch(request),
          },
          mock: {
            baseUrl,
            create: () => {
              const api = new GoogleTagManagerAPI({ now })
              return {
                fetch: async (request: Request) => {
                  const response = await api.fetch(request)
                  if (new URL(request.url).pathname !== "/gtm.js") return response
                  return new Response("/* diverged */", {
                    status: response.status === 200 ? 404 : 200,
                    headers: response.headers,
                  })
                },
              }
            },
          },
          cleanup: () => reference.reset(),
          only: ["GetContainerScript"],
          numRuns: 10,
          maxCommands: 3,
          seed: 42,
          invalidProbability: 0,
          sleep: async () => {},
          log: () => {},
        }),
      ).rejects.toBeInstanceOf(ParityError)
    },
    { timeout: 60_000 },
  )
})
