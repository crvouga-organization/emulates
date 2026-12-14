import { expect, test } from "bun:test"
import { usageTransport } from "./examples/usage.js"

test("synthetic reporting failures do not consume quota or reset unrelated windows", async () => {
  let time = 0
  const reports = usageTransport(() => time)
  for (const ns of ["first", "second"])
    reports.seed(ns, [
      {
        bearer: "a",
        account: "one",
        primary: { used: 100, resetMs: 1000 },
        weekly: { used: 38, resetMs: 5000 },
        reports: [{ error: 429 }, { delayMs: 1 }],
      },
      { bearer: "b", account: "two", primary: { used: 10, resetMs: 2000 }, weekly: null },
      { bearer: "expired", expired: true },
    ])
  const get = (key: string, ns = "first", account?: string) =>
    reports.fetch(
      new Request(
        account ? "http://fixture/backend-api/wham/usage" : "http://fixture/api/oauth/usage",
        {
          headers: {
            authorization: `Bearer ${key}`,
            "x-mockingbird-namespace": ns,
            ...(account
              ? { "chatgpt-account-id": account }
              : { "anthropic-beta": "oauth-2025-04-20" }),
          },
        },
      ),
    )
  expect((await get("a")).status).toBe(429)
  expect((await (await get("a")).json()).five_hour.utilization).toBe(100)
  expect((await (await get("b")).json()).seven_day).toBeNull()
  expect(
    (await (await get("b", "first", "two")).json()).rate_limit.primary_window.used_percent,
  ).toBe(10)
  expect((await get("b", "first", "one")).status).toBe(401)
  expect((await get("expired")).status).toBe(401)
  time = 1000
  expect((await (await get("a", "first", "one")).json()).rate_limit).toMatchObject({
    primary_window: { used_percent: 0, limit_window_seconds: 18000 },
    secondary_window: { used_percent: 38, limit_window_seconds: 604800 },
  })
  time = 5000
  expect((await (await get("a")).json()).seven_day.utilization).toBe(0)
  reports.reset("first")
  expect((await get("a")).status).toBe(401)
  expect((await get("a", "second")).status).toBe(429)
})
