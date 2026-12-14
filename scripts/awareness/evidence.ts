import { homedir } from "node:os"
import { join } from "node:path"

export const state = join(homedir(), ".local/state/mockingbird-awareness")

type Observation = {
  repo: string
  date: string
  source: string
  kind: "integration" | "ci" | "continued"
}

// Count one project once. Continued use requires independent evidence on a later date.
export function adoption(rows: Observation[]) {
  const first = new Map<string, number>()
  const ci = new Set<string>()
  const continued = new Set<string>()
  for (const row of rows) {
    const repo = row.repo.toLowerCase()
    const date = Date.parse(row.date)
    if (
      !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
      !Number.isFinite(date) ||
      !/^https:\/\//.test(row.source) ||
      !["integration", "ci", "continued"].includes(row.kind)
    ) {
      throw new Error("Invalid adoption observation")
    }
    if (repo.startsWith("crvouga-organization/") || repo.startsWith("crvouga/")) continue
    if (row.kind === "continued") continue
    first.set(repo, Math.min(first.get(repo) ?? date, date))
    if (row.kind === "ci") ci.add(repo)
  }
  for (const row of rows) {
    const repo = row.repo.toLowerCase()
    const start = first.get(repo)
    if (
      row.kind === "continued" &&
      start !== undefined &&
      Date.parse(row.date) - start >= 14 * 86400000
    )
      continued.add(repo)
  }
  return { integrations: first.size, retained: continued.size, ci: ci.size }
}

export async function evidence() {
  const file = Bun.file(join(state, "evidence.jsonl"))
  const rows = (await file.exists())
    ? (await file.text())
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line))
    : []
  return adoption(rows)
}
