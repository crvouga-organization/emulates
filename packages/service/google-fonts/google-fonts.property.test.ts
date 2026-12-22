import { describe, expect, test } from "bun:test"
import { ParityError, parity } from "@crvouga/emulates-parity"
import { fcParameters } from "@crvouga/emulates-testing"
import fc from "fast-check"
import { document, GoogleFontsAPI, supportedOperationIds } from "./src/index.js"

const params = fcParameters(process.env)
const MOCK_HOST = "fonts.emulates.local"
const now = () => 1_700_000_000_000

describe("GoogleFontsAPI self-parity", () => {
  test(
    "independent instances agree on every random walk and conform to the spec",
    async () => {
      const reference = new GoogleFontsAPI({ now })
      const report = await parity({
        provider: "google-fonts",
        spec: document,
        real: {
          baseUrl: `https://${MOCK_HOST}`,
          allowedHosts: [MOCK_HOST],
          fetch: (request) => reference.fetch(request),
        },
        mock: {
          create: () => new GoogleFontsAPI({ now }),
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
          const reference = new GoogleFontsAPI({ now })
          const faulty = () => {
            const api = new GoogleFontsAPI({ now })
            return {
              fetch: async (request: Request) => {
                const response = await api.fetch(request)
                if (new URL(request.url).pathname !== "/css2") return response
                return new Response("/* diverged */", {
                  status: response.status === 200 ? 400 : 200,
                  headers: response.headers,
                })
              },
            }
          }
          const failure = await parity({
            provider: "google-fonts",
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
            only: ["GetCss2"],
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
