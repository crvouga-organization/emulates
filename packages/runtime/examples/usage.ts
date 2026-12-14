// Consumer-owned response fixtures for private subscription reports. No vendor client,
// routing to a live service, session discovery or credential persistence.
export type WindowFixture = { used: number; resetMs: number }
export type AccountFixture = {
  bearer: string
  account?: string
  expired?: boolean
  primary?: WindowFixture
  weekly?: WindowFixture | null
  reports?: { error?: 401 | 429; delayMs?: number }[]
}

export function usageTransport(now: () => number) {
  const scripts = new Map<string, AccountFixture[]>()
  return {
    seed(namespace: string, accounts: AccountFixture[]) {
      scripts.set(namespace, structuredClone(accounts))
    },
    reset(namespace: string) {
      scripts.delete(namespace)
    },
    async fetch(request: Request) {
      const namespace = request.headers.get("x-mockingbird-namespace") ?? "default"
      const path = new URL(request.url).pathname
      const weeklyReport = path === "/api/oauth/usage"
      if (request.method !== "GET" || (!weeklyReport && path !== "/backend-api/wham/usage"))
        return new Response(null, { status: 404 })
      const account = request.headers.get("chatgpt-account-id")
      const identity = scripts
        .get(namespace)
        ?.find(
          (row) =>
            request.headers.get("authorization") === `Bearer ${row.bearer}` &&
            (account === null || account === row.account),
        )
      if (!identity || identity.expired) return new Response(null, { status: 401 })
      const report = identity.reports?.shift()
      if (report?.delayMs)
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => {
            request.signal.removeEventListener("abort", abort)
            resolve()
          }, report.delayMs)
          function abort() {
            clearTimeout(timer)
            reject(request.signal.reason)
          }
          if (request.signal.aborted) abort()
          else request.signal.addEventListener("abort", abort, { once: true })
        })
      if (report?.error) return new Response(null, { status: report.error })
      const at = now()
      function window(row: WindowFixture | null | undefined, seconds: number) {
        if (!row) return row
        const period = seconds * 1000
        const elapsed = at < row.resetMs ? 0 : 1 + Math.floor((at - row.resetMs) / period)
        const used = elapsed ? 0 : row.used
        const reset = row.resetMs + elapsed * period
        return weeklyReport
          ? { utilization: used, resets_at: new Date(reset).toISOString() }
          : {
              used_percent: used,
              limit_window_seconds: seconds,
              reset_at: Math.floor(reset / 1000),
            }
      }
      const primary = window(identity.primary, 18000)
      const weekly = window(identity.weekly, 604800)
      return Response.json(
        weeklyReport
          ? { five_hour: primary, seven_day: weekly }
          : { rate_limit: { primary_window: primary, secondary_window: weekly } },
      )
    },
  }
}
