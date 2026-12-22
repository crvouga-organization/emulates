import { expect, test } from "bun:test"
import { ParityError, parity } from "@crvouga/emulates-parity"
import { fcParameters } from "@crvouga/emulates-testing"
import { document, VercelBotIdAPI } from "./src/index.js"

const baseUrl = "https://botid.test"
const now = () => Date.UTC(2026, 0, 1)
const headers = () => ({
  "content-type": "application/json",
  "x-vercel-oidc-token": "fake-oidc-token",
})

test(
  "parity-enabled BotID operations agree between independent instances",
  async () => {
    const reference = new VercelBotIdAPI({ now })
    const params = fcParameters(process.env)
    const report = await parity({
      provider: "vercel-botid",
      spec: document,
      real: {
        baseUrl,
        allowedHosts: ["botid.test"],
        headers,
        fetch: (request) => reference.fetch(request),
      },
      mock: { baseUrl, headers, create: () => new VercelBotIdAPI({ now }) },
      cleanup: () => reference.reset(),
      includeUnsafe: true,
      numRuns: params.numRuns ?? 40,
      maxCommands: 20,
      latencyToleranceMs: 1000,
      ...(params.seed === undefined ? {} : { seed: params.seed }),
      sleep: async () => {},
      log: () => {},
    })
    expect(Object.keys(report.exercised).sort()).toEqual(["CheckBotId"])
  },
  { timeout: 60_000 },
)

test(
  "deliberately divergent BotID instance is caught",
  async () => {
    const reference = new VercelBotIdAPI({ now })
    await expect(
      parity({
        provider: "vercel-botid",
        spec: document,
        real: {
          baseUrl,
          allowedHosts: ["botid.test"],
          headers,
          fetch: (request) => reference.fetch(request),
        },
        mock: {
          baseUrl,
          headers,
          create: () => ({
            fetch: async () => Response.json({ isBot: true, isVerifiedBot: false }),
          }),
        },
        only: ["CheckBotId"],
        includeUnsafe: true,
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
