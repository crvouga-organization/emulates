import { api, type Send } from "./smoke.js"

// A new domain or a replacement Worker can take time to reach the runner.
// Retry only GET. Once a write has started, never replay it automatically.
export async function ready(
  send: Send,
  revision: string | undefined,
  sleep: (ms: number) => Promise<void> = Bun.sleep,
) {
  for (const delay of [0, 1000, 2000, 4000, 8000, 15000, 30000]) {
    if (delay) await sleep(delay)
    const health = await send(`${api}/healthz`).catch(() => undefined)
    if (!health) continue
    const current = health.headers.get("x-mockingbird-revision")
    if (health.status === 200 && (!revision || revision === current)) {
      const body = (await health.json().catch(() => null)) as { ok?: unknown } | null
      if (body?.ok === true) return true
    } else {
      await health.body?.cancel().catch(() => {})
      if (health.status === 429 || health.status === 401 || health.status === 403) return false
    }
  }
  return false
}
