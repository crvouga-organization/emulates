import { HeartFill } from "@gravity-ui/icons"
import { buttonVariants } from "@heroui/react"
import { useCallback, useEffect, useState } from "react"

type Sponsor = { login: string; monthly: number; gift?: true }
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
  usage?: number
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
  support?: {
    login: string
    at: number
    count: number
    monthly: number
    gifts: number
    sponsors?: Sponsor[]
  }
}
const modes = {
  100: ["Normal", "Up to three database connections per fleet."],
  50: ["Reduced", "Daily admission limits are halved."],
  25: ["Limited", "Two database connections per fleet. New fleets keep three idle days."],
  10: ["Existing fleets only", "New fleets are paused. One database connection per fleet."],
  0: ["Paused", "New work is paused. Owner cleanup remains subject to the daily limit."],
}
const money = (n?: number) => (n === undefined ? "Unreported" : `$${(n / 100).toFixed(2)}`)
const stamp = (ms: number) => `${new Date(ms).toISOString().slice(0, 16).replace("T", " ")} UTC`
const sponsorHref = (login: string) => `https://github.com/sponsors/${encodeURIComponent(login)}`

async function read() {
  const res = await fetch("https://fleet.emulates.dev/v1/transparency", {
    credentials: "omit",
    referrerPolicy: "no-referrer",
    redirect: "error",
    signal: AbortSignal.timeout(5000),
  })
  if (!res.ok) throw Error()
  const data: Snapshot = await res.json()
  if (
    !Object.hasOwn(modes, data.percent) ||
    !Number.isFinite(data.sampled) ||
    !Number.isSafeInteger(data.httpRemaining) ||
    !Number.isSafeInteger(data.httpLimit) ||
    (data.login !== undefined &&
      !/^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,37}[a-zA-Z0-9])?$/.test(data.login))
  )
    throw Error()
  return data
}

export function Funding() {
  const [data, set] = useState<Snapshot | null>()
  const [asked, setAsked] = useState(false)
  const refresh = useCallback(() => {
    setAsked(true)
    return read()
      .then(set, () => set(null))
      .finally(() => setAsked(false))
  }, [])
  useEffect(() => {
    if (location.hostname === "emulates.dev" && window === window.top) void refresh()
  }, [refresh])
  const account = data?.login

  const billing = data?.billing
  const v = data?.verified

  const reserve = v?.reserve
  const stale =
    !!data?.updated &&
    (Date.now() - data.updated > 26 * 3600000 ||
      stamp(data.updated).slice(0, 7) !== stamp(Date.now()).slice(0, 7))
  const support =
    account &&
    data?.support?.login.toLowerCase() === account.toLowerCase() &&
    Date.now() - data.support.at <= 26 * 3600000
      ? data.support
      : undefined
  const people = support?.sponsors
  const target = data?.updated ? data.estimate : billing?.fixed
  const received = stale ? undefined : v?.donations
  return (
    <section
      id="funding"
      aria-label="Sponsors and hosting"
      className="my-10 overflow-hidden rounded-2xl border border-border bg-surface text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-4 bg-accent/5 p-5 sm:p-6">
        <div>
          <h2 className="flex items-center gap-2 text-xl font-bold tracking-tight">
            <HeartFill aria-hidden="true" className="text-rose-500" width={20} height={20} />
            Keep free infra running
          </h2>
          <p className="mt-2 max-w-sm text-muted">
            {account
              ? "Give once or monthly through GitHub Sponsors."
              : "Donations help cover hosting costs."}{" "}
            Everyone gets the same access.
          </p>
        </div>
        {account ? (
          <a
            className={`${buttonVariants({ variant: "primary" })} no-underline`}
            href={sponsorHref(account)}
            target="_blank"
            rel="noopener noreferrer"
          >
            Sponsor on GitHub ↗
          </a>
        ) : data ? (
          <span className="rounded-full border border-border bg-surface px-3 py-1 text-xs font-medium">
            Donations paused
          </span>
        ) : null}
      </div>
      <div className="p-5 sm:p-6">
        {stale ? (
          <p role="alert" className="mb-4 font-medium">
            Figures are stale. Showing the last reported period.
          </p>
        ) : null}
        {target !== undefined ? (
          <div className="mb-5">
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <strong className="text-base tabular-nums">
                {received !== undefined
                  ? `${money(received)} of ${money(target)} covered`
                  : `${money(target)} ${data?.updated ? "estimated spend" : "fixed monthly costs"}`}
              </strong>
              <span className="text-xs text-muted">
                {received !== undefined
                  ? "Settled donations this month"
                  : billing
                    ? `${money(billing.ceiling)} budget ceiling`
                    : "Last reported estimate"}
              </span>
            </div>
            {received !== undefined && target > 0 ? (
              <progress
                aria-label="Estimated costs covered by settled donations"
                className="mt-3 block h-2 w-full overflow-hidden rounded-full [&::-webkit-progress-bar]:bg-default [&::-webkit-progress-value]:bg-accent [&::-moz-progress-bar]:bg-accent"
                value={Math.min(received, target)}
                max={target}
              />
            ) : null}
          </div>
        ) : null}
        {support ? (
          <dl className="mb-4 grid grid-cols-3 gap-3 rounded-xl bg-background p-4">
            {(
              [
                ["Monthly pledges", money(support.monthly)],
                ["One-time gifts", money(support.gifts)],
                ["Recurring sponsors", support.count],
              ] as const
            ).map(([label, value]) => (
              <div key={label}>
                <dt className="min-h-8 text-xs text-muted sm:min-h-0">{label}</dt>
                <dd className="mt-1 font-semibold tabular-nums">{value}</dd>
              </div>
            ))}
          </dl>
        ) : null}
        {account ? (
          <p className="text-xs text-muted">
            Only public GitHub sponsors are named. Private support stays anonymous.
          </p>
        ) : null}
        {people && people.length > 0 ? (
          <ul className="mt-4 flex flex-wrap gap-2" aria-label="Public sponsors">
            {people.map((person) => (
              <li key={person.login} className="max-w-full">
                <a
                  className={[
                    "flex items-center gap-2 rounded-full border border-border bg-background",
                    "py-1 pr-3 pl-1 no-underline",
                  ].join(" ")}
                  href={`https://github.com/${encodeURIComponent(person.login)}`}
                  target="_blank"
                  rel="noopener"
                >
                  <span
                    aria-hidden="true"
                    className={[
                      "grid size-7 place-items-center rounded-full",
                      "bg-surface text-xs font-semibold",
                    ].join(" ")}
                  >
                    {person.login.slice(0, 2).toUpperCase()}
                  </span>
                  <span className="min-w-0 break-all font-medium">{person.login}</span>
                  <span className="text-xs text-muted">
                    {person.gift ? "one-time" : `${money(person.monthly)}/mo`}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        ) : null}
        <div aria-live="polite" className="mt-5 border-t border-border pt-4">
          {!data ? (
            <p className="text-muted">
              {data === null
                ? "Hosting status is unavailable right now."
                : asked
                  ? "Loading hosting status."
                  : "Hosting status loads with the public figures."}
            </p>
          ) : (
            <>
              <p>
                <strong>{modes[data.percent][0]}</strong>
                {data.usage !== undefined ? ` · usage cap ${data.usage}%` : null}.{" "}
                {modes[data.percent][1]}
              </p>
              <p className="mt-1 text-muted">
                About {data.httpRemaining.toLocaleString("en-US")} of{" "}
                {data.httpLimit.toLocaleString("en-US")} HTTP calls left today.
                {data.tcpSeconds !== undefined
                  ? ` ${(data.tcpSeconds / 3600).toFixed(1)} fleet-hours of database time left.`
                  : ""}
              </p>
              {billing && data.updated ? (
                <p role="status" className="mt-2 text-muted">
                  Billing data is incomplete. Showing the last reported figures.
                </p>
              ) : null}
              {billing && !data.updated ? (
                <p className="mt-2 text-muted">
                  {billing.workers === "no_current_period" &&
                  billing.durable_objects === "no_current_period"
                    ? "Metered spending will appear when the billing period starts."
                    : "Metered spending is temporarily unavailable."}
                </p>
              ) : null}
            </>
          )}
        </div>
        {data?.updated ? (
          <details className="mt-4">
            <summary className="cursor-pointer font-medium">Budget figures</summary>

            <dl
              className={[
                "my-3 grid grid-cols-2 gap-px overflow-hidden rounded-lg",
                "bg-border sm:grid-cols-3",
              ].join(" ")}
            >
              {(
                [
                  ["Estimated spend", money(data.estimate)],
                  ["Operating budget", money(data.budget)],
                  ["Available per day", money(data.dailyCents)],
                  ["Projected monthly spend", money(data.projected)],
                  ["Verified spend", money(v?.spent)],
                  ["Settled donations", money(v?.donations)],
                  ["Reserve", money(reserve)],
                  ["Monthly pledges", money(support?.monthly)],
                  ["Recurring sponsors", support?.count ?? "Unreported"],
                ] as const
              ).map(([key, value]) => (
                <div key={key} className="bg-background p-3">
                  <dt className="text-xs text-muted">{key}</dt>
                  <dd className="mt-1 font-semibold tabular-nums">{value}</dd>
                </div>
              ))}
            </dl>
            <p className="text-muted">
              {v?.donations === undefined
                ? "Funding balance unknown."
                : v.donations >= data.estimate
                  ? "Settled donations cover estimated costs."
                  : "Settled donations fall short of estimated costs."}{" "}
              Updated {stamp(data.updated)}. Buffer {money(data.lag)}.
              {support ? ` GitHub estimates as of ${stamp(support.at)}.` : ""}
            </p>
          </details>
        ) : null}
        <button
          type="button"
          disabled={asked}
          onClick={refresh}
          className="mt-4 rounded-md border border-border px-3 py-1.5 font-medium hover:bg-default"
        >
          {asked ? "Refreshing…" : "Refresh figures"}
        </button>
      </div>
    </section>
  )
}
