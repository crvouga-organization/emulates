// Read-only discovery. Keep just the public discussion IDs, dates and fixed topics.
// Do not persist author details, copy comments into reports or treat mentions as adoption.
const queries = ["testcontainers", "playwright email", "localstack", "mockingbird.codes"]

export async function research(now = Date.now()) {
  const since = Math.floor(now / 1000) - 14 * 86400
  const findings = new Map<string, { topic: string; date: string; url: string }>()
  const unavailable = []
  for (const topic of queries) {
    const url = new URL("https://hn.algolia.com/api/v1/search_by_date")
    url.search = new URLSearchParams({
      query: topic,
      hitsPerPage: "20",
      numericFilters: `created_at_i>${since}`,
    }).toString()
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(8000) })
      if (response.status === 429) {
        unavailable.push("Search rate limited, remaining requests skipped")
        break
      }
      if (!response.ok) throw new Error("Search unavailable")
      const data = await response.json()
      for (const item of data.hits) {
        const id = String(item.story_id ?? item.objectID)
        if (!/^\d+$/.test(id) || findings.has(id)) continue
        const text = [item.title, item.comment_text, item.story_text, item.url].join(" ")
        if (
          topic === "mockingbird.codes"
            ? !text.includes(topic)
            : !/\b(slow|latency|wait|flaky|parallel|isolation|overhead|startup|setup|docker|CI)\b/i.test(
                text,
              )
        )
          continue
        findings.set(id, {
          topic,
          date: new Date(item.created_at).toISOString().slice(0, 10),
          url: `https://news.ycombinator.com/item?id=${id}`,
        })
      }
    } catch {
      unavailable.push(topic)
    }
  }
  return { findings: [...findings.values()], unavailable }
}
