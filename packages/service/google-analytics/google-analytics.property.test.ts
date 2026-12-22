import { describe, expect, test } from "bun:test"
import { ParityError, parity } from "@crvouga/emulates-parity"
import { fcParameters } from "@crvouga/emulates-testing"
import fc from "fast-check"
import { document, GoogleAnalyticsAPI, supportedOperationIds } from "./src/index.js"

const params = fcParameters(process.env)
const MOCK_HOST = "mock.google-analytics.local"
const now = () => 1_700_000_000_000

describe("GoogleAnalyticsAPI", () => {
  test(
    "self-parity: independent instances agree on every random walk and conform to the spec",
    async () => {
      const reference = new GoogleAnalyticsAPI({ now })
      const report = await parity({
        provider: "google-analytics",
        spec: document,
        real: {
          baseUrl: `https://${MOCK_HOST}`,
          allowedHosts: [MOCK_HOST],
          fetch: (request) => reference.fetch(request),
        },
        mock: {
          create: () => new GoogleAnalyticsAPI({ now }),
          baseUrl: `https://${MOCK_HOST}`,
        },
        cleanup: async () => {
          await reference.reset()
        },
        includeUnsafe: true,
        numRuns: params.numRuns ?? 25,
        maxCommands: 20,
        latencyToleranceMs: 1_000,
        ...(params.seed === undefined ? {} : { seed: params.seed }),
        env: process.env,
        sleep: async () => {},
        log: () => {},
      })
      expect(report.walks).toBeGreaterThan(0)
      expect(Object.keys(report.exercised).sort()).toEqual([...supportedOperationIds].sort())
    },
    { timeout: 120_000 },
  )

  test(
    "a deliberately divergent instance is caught and shrunk",
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.integer(), async (seed) => {
          const reference = new GoogleAnalyticsAPI({ now })
          const faulty = () => {
            const api = new GoogleAnalyticsAPI({ now })
            return {
              fetch: async (request: Request) => {
                const response = await api.fetch(request)
                if (response.status !== 200) return response
                // Faulty mock drops validationMessages from /debug/mp/collect.
                return Response.json({ validationMessages: [] }, { status: 200 })
              },
            }
          }
          const failure = await parity({
            provider: "google-analytics",
            spec: document,
            real: {
              baseUrl: `https://${MOCK_HOST}`,
              allowedHosts: [MOCK_HOST],
              fetch: (r) => reference.fetch(r),
            },
            mock: { create: faulty, baseUrl: `https://${MOCK_HOST}` },
            cleanup: async () => {
              await reference.reset()
            },
            only: ["DebugMeasurementProtocol"],
            numRuns: 20,
            maxCommands: 3,
            seed,
            sleep: async () => {},
            log: () => {},
          }).then(
            () => undefined,
            (error: unknown) => error,
          )
          expect(failure).toBeInstanceOf(ParityError)
        }),
        { ...params, numRuns: 3 },
      )
    },
    { timeout: 60_000 },
  )
})
