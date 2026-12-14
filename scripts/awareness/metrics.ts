/** Public download signals. Never infer individual users or retention from downloads. */
import { join } from "node:path"

export const sample = ["postgres", "redis", "s3", "stripe", "twilio", "resend"]

export function periods(now: Date) {
  const day = (offset: number) =>
    new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - offset))
      .toISOString()
      .slice(0, 10)
  // Use complete weeks ending on Sunday. Leave a day for npm to publish data.
  const end = ((now.getUTCDay() + 5) % 7) + 2
  return { start: day(end + 13), split: day(end + 6), end: day(end) }
}

export function summarize(
  rows: { day: string; downloads: number }[],
  window: ReturnType<typeof periods>,
) {
  const counts = new Map(rows.map((row) => [row.day, row.downloads]))
  let previous = 0
  let current = 0
  for (let i = 0; i < 14; i++) {
    const date = new Date(Date.parse(window.start) + i * 86400000).toISOString().slice(0, 10)
    const value = counts.get(date)
    if (value === undefined || !Number.isSafeInteger(value) || value < 0) return null
    if (date < window.split) previous += value
    else current += value
  }
  return { previous, current }
}

export async function downloads(now = new Date()) {
  const window = periods(now)
  const results = []
  for (const name of sample) {
    const pkg = await Bun.file(join("packages/service", name, "package.json")).json()
    const url = `https://api.npmjs.org/downloads/range/${window.start}:${window.end}/${encodeURIComponent(pkg.name)}`
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(8000) })
      if (response.status === 429) {
        results.push({ name, url, counts: null, status: "rate limited, stopped" })
        break
      }
      const counts = response.ok ? summarize((await response.json()).downloads, window) : null
      results.push({
        name,
        url,
        counts,
        status: counts ? "ok" : `incomplete (HTTP ${response.status})`,
      })
    } catch {
      results.push({ name, url, counts: null, status: "unavailable" })
    }
  }
  return { window, results }
}
