import { describe, expect, test } from "bun:test"
import { ParityError, parity } from "@crvouga/emulates-parity"
import { fcParameters } from "@crvouga/emulates-testing"
import fc from "fast-check"
import { document, EmbedsAPI, supportedOperationIds } from "./src/index.js"

const params = fcParameters(process.env)
const MOCK_HOST = "embeds.emulates.local"
const now = () => 1_700_000_000_000

describe("EmbedsAPI self-parity", () => {
  test(
    "independent instances agree on every random walk and conform to the spec",
    async () => {
      const reference = new EmbedsAPI({ now })
      const report = await parity({
        provider: "embeds",
        spec: document,
        real: {
          baseUrl: `https://${MOCK_HOST}`,
          allowedHosts: [MOCK_HOST],
          fetch: (request) => reference.fetch(request),
        },
        mock: {
          create: () => new EmbedsAPI({ now }),
          baseUrl: `https://${MOCK_HOST}`,
        },
        cleanup: async () => {
          await reference.reset()
        },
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
    "a deliberately divergent instance is caught and shrunk",
    async () => {
      await fc.assert(
        fc.asyncProperty(fc.integer(), async (seed) => {
          const reference = new EmbedsAPI({ now })
          const faulty = () => {
            const api = new EmbedsAPI({ now })
            return {
              fetch: async (request: Request) => {
                const response = await api.fetch(request)
                if (request.method !== "GET") return response
                return new Response("diverged", {
                  status: response.status === 200 ? 404 : 503,
                  headers: response.headers,
                })
              },
            }
          }
          const failure = await parity({
            provider: "embeds",
            spec: document,
            real: {
              baseUrl: `https://${MOCK_HOST}`,
              allowedHosts: [MOCK_HOST],
              fetch: (r) => reference.fetch(r),
            },
            mock: {
              create: faulty,
              baseUrl: `https://${MOCK_HOST}`,
            },
            cleanup: async () => {
              await reference.reset()
            },
            only: ["GetEmbed"],
            numRuns: 10,
            maxCommands: 3,
            seed,
            invalidProbability: 0,
            sleep: async () => {},
            log: () => {},
          }).catch((error: unknown) => error)
          expect(failure).toBeInstanceOf(ParityError)
        }),
        { numRuns: 3, seed: params.seed ?? 42 },
      )
    },
    { timeout: 60_000 },
  )
})
