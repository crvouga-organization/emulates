import { useCallback, useEffect, useState } from "react"

type Snapshot = {
  billing?: {
    checked: number
    workers: string
    durable_objects: string
    fixed: number
    ceiling: number
  }
  tcpSeconds?: number
  durationPerDay?: number
  dailyCents?: number
  projected?: number
  retentionDays?: number
  sampled: number
  updated?: number
  dirty?: number
  login?: string
  httpRemaining: number
  httpLimit: number
  tcpLimit: number
  percent: 0 | 10 | 25 | 50 | 100
  budget: number
  estimate: number
  lag: number
  goal: number
  toReserve?: number
  verified?: {
    asOf?: number
    donations?: number
    reserve?: number
    spent?: number
    active?: number
  }
  support?: { login: string; at: number; count: number; monthly: number; gifts: number }
}
const modes = {
  100: ["Normal", "Up to three database connections per fleet."],
  50: [
    "Reduced",
    "Spending or compute usage is ahead of budget. Daily admission limits are halved.",
  ],
  25: [
    "Limited",
    "Two database connections per fleet. New signed URLs get three days of idle retention.",
  ],
  10: ["Existing fleets only", "New fleets are paused. One database connection per fleet."],
  0: [
    "Hosted service paused",
    "New work is paused. Owner cleanup remains subject to the daily limit.",
  ],
}
const tiers = [
  "$1 Supporter",
  "$5 Contributor",
  "$10 Infrastructure supporter",
  "$25 Project sponsor",
  "$100 Company sponsor",
  "$500 Infrastructure partner",
]
const money = (n?: number) => (n === undefined ? "Unreported" : `$${(n / 100).toFixed(2)}`)
const stamp = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`

async function read() {
  const res = await fetch("https://fleet.mockingbird.codes/v1/transparency", {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  })
  if (!res.ok) throw Error()
  const data: Snapshot = await res.json()
  if (!modes[data.percent] || !data.sampled) throw Error()
  return data
}
export function Funding() {
  const [data, set] = useState<Snapshot | null>()
  const refresh = useCallback(() => read().then(set, () => set(null)), [])
  useEffect(() => {
    if (location.hostname === "mockingbird.codes" && window === window.top) void refresh()
  }, [refresh])
  const v = data?.verified
  const reserve = v?.reserve
  const support = data?.support
  const billing = data?.billing
  const stale =
    data?.updated &&
    (Date.now() - data.updated > 26 * 3600000 ||
      stamp(data.updated).slice(0, 7) !== stamp(Date.now()).slice(0, 7))
  return (
    <section
      id="funding"
      aria-label="Hosting budget"
      className="my-10 rounded-xl border border-border bg-surface p-5 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-xl font-bold">Hosting budget</h2>
        <button
          type="button"
          onClick={refresh}
          className="rounded-md border border-border px-3 py-1.5"
        >
          Refresh figures
        </button>
      </div>
      <p className="mt-2">
        Donations help keep hosting free. Local use stays unlimited in every mode.
      </p>
      <div aria-live="polite">
        {!data ? (
          <p className="mt-4 text-muted">
            {data === null
              ? "Reporting unavailable. Try again later."
              : "Load the latest public figures to see service limits."}
          </p>
        ) : (
          <>
            <p className="my-4">
              <strong>{modes[data.percent][0]}</strong> · {modes[data.percent][1]}
              {data.percent >= 50 && data.retentionDays !== undefined
                ? data.retentionDays === 0
                  ? " Saved fleets persist in cold storage with no idle expiry; empty fleets expire after 7 days."
                  : ` New fleets get ${data.retentionDays} days of idle retention.`
                : null}
            </p>
            <p>
              About {data.httpRemaining.toLocaleString("en-US")} of{" "}
              {data.httpLimit.toLocaleString("en-US")} HTTP calls left today. Daily TCP limit of{" "}
              {data.tcpLimit.toLocaleString("en-US")} upgrades
              {data.tcpSeconds !== undefined
                ? ` and ${(data.tcpSeconds / 3600).toFixed(1)} active fleet-hours`
                : ""}
              . Sampled {stamp(data.sampled)}.
            </p>
            {billing ? (
              <p className="my-4" role="status">
                {billing.workers === "no_current_period" &&
                billing.durable_objects === "no_current_period"
                  ? "Cloudflare reported no current billing period for Workers or Durable Objects."
                  : "Cloudflare usage figures are incomplete."}{" "}
                Checked {stamp(billing.checked)}. Monthly fixed cost estimate {money(billing.fixed)}
                . Budget ceiling {money(billing.ceiling)}. Current metered spend is unknown.
                {data.updated ? " Showing the last reported figures below." : ""}
              </p>
            ) : null}
            {data.updated ? (
              <>
                <h3 className="mt-5 font-semibold">{stamp(data.updated).slice(0, 7)} · USD</h3>
                {stale ? (
                  <p role="alert">Figures are stale. Showing the last reported period.</p>
                ) : null}
                <dl className="my-3 grid grid-cols-2 gap-px overflow-hidden rounded-lg bg-border sm:grid-cols-3">
                  {[
                    ["Estimated spend", money(data.estimate)],
                    ["Operating budget", money(data.budget)],
                    ["Available per day", money(data.dailyCents)],
                    ["Projected monthly spend", money(data.projected)],
                    [
                      "Daily compute headroom",
                      data.durationPerDay === undefined
                        ? "Unknown"
                        : `${data.durationPerDay.toLocaleString("en-US")} GB-s`,
                    ],
                    [
                      "Remaining after buffer",
                      money(Math.max(0, data.budget - data.estimate - data.lag)),
                    ],
                    ["Verified spend", money(v?.spent)],
                    ["Settled net donations", money(v?.donations)],
                    ["Active environments", v?.active ?? "Unreported"],
                    ["Reserve", money(reserve)],
                    ["Reserve goal", money(data.goal)],
                    [
                      "Estimated runway",
                      reserve !== undefined && data.estimate > 0
                        ? `${(reserve / data.estimate).toFixed(1)} months`
                        : "Unknown",
                    ],
                    ["Monthly pledges", money(support?.monthly)],
                    ["Recurring sponsors", support?.count ?? "Unreported"],
                    ["One-time pledges", money(support?.gifts)],
                  ].map(([key, value]) => (
                    <div key={key} className="bg-background p-3">
                      <dt className="text-xs text-muted">{key}</dt>
                      <dd className="mt-1 font-semibold tabular-nums">{value}</dd>
                    </div>
                  ))}
                </dl>
                <p>
                  {v?.donations === undefined
                    ? "Funding balance unknown."
                    : v.donations >= data.estimate
                      ? "Settled donations cover estimated costs."
                      : "Settled donations fall short of estimated costs."}{" "}
                  Cloudflare usage and fixed cost estimates updated {stamp(data.updated)}. Buffer{" "}
                  {money(data.lag)}. Runway uses this period’s estimate.
                </p>
                {v?.asOf ? (
                  <p>
                    Operator totals through {stamp(v.asOf)}. Planned reserve contribution{" "}
                    {money(data.toReserve)}.
                  </p>
                ) : null}
                {support ? (
                  <p>
                    GitHub Sponsors estimates as of {stamp(support.at)}.{" "}
                    {(data.dirty ?? 0) >= support.at || Date.now() - support.at > 26 * 3600000
                      ? "Awaiting reconciliation."
                      : ""}{" "}
                    Pledges are excluded from available funds.
                  </p>
                ) : (
                  <p>GitHub Sponsors estimates unavailable.</p>
                )}
              </>
            ) : billing ? null : (
              <p>Monthly totals have not been reported.</p>
            )}
          </>
        )}
      </div>
      <details className="mt-4">
        <summary className="cursor-pointer font-semibold">Support hosting</summary>
        <p className="my-2">Suggested monthly tiers give everyone the same access.</p>
        <ul>
          {tiers.map((t) => (
            <li key={t}>{t}</li>
          ))}
        </ul>
        <a
          className="mt-3 inline-block underline"
          href={
            data?.login
              ? `https://github.com/sponsors/${encodeURIComponent(data.login)}`
              : "https://github.com/sponsors"
          }
        >
          {data?.login ? "Sponsor on GitHub" : "About GitHub Sponsors"}
        </a>
      </details>
    </section>
  )
}
