import { expect, test } from "bun:test"
import { periods, summarize } from "./metrics.ts"

test("keeps weeks complete across year boundaries and npm publication delay", () => {
  const monday = periods(new Date("2027-01-04T10:00Z"))
  expect(monday).toEqual({ start: "2026-12-14", split: "2026-12-21", end: "2026-12-27" })
  expect(periods(new Date("2027-01-05T00:00Z")).end).toBe("2027-01-03")
})

test("missing daily counts are unknown, not zero", () => {
  const window = periods(new Date("2027-01-05T00:00Z"))
  const rows = Array.from({ length: 14 }, (_, i) => ({
    day: new Date(Date.parse(window.start) + i * 86400000).toISOString().slice(0, 10),
    downloads: i < 7 ? 0 : 2,
  }))
  expect(summarize(rows, window)).toEqual({ previous: 0, current: 14 })
  expect(summarize(rows.slice(1), window)).toBeNull()
})

import { adoption } from "./evidence.ts"

test("adoption deduplicates CI and excludes internal projects and premature follow-ups", () => {
  const integration = {
    repo: "example/app",
    kind: "integration" as const,
    date: "2026-12-01",
    source: "https://example.org/test",
  }
  expect(
    adoption([
      { ...integration, repo: "crvouga-organization/app" },
      { ...integration, kind: "continued", date: "2026-12-15" },
      integration,
      { ...integration, repo: "EXAMPLE/app", kind: "ci" },
      { ...integration, repo: "example/demo" },
      { ...integration, repo: "example/demo", kind: "continued", date: "2026-12-14" },
    ]),
  ).toEqual({ integrations: 2, ci: 1, retained: 1 })
})
