import { buttonVariants } from "@heroui/react"
import { useCallback, useEffect, useState } from "react"

type Sponsor = { login: string; monthly: number; gift?: true }
type Snapshot = {
  billing?: {
    workers: string
    durable_objects: string
    fixed: number
    ceiling: number
  }
  tcpSeconds?: number
  sampled: number
  updated?: number
  login?: string
  httpRemaining: number
  httpLimit: number
  percent: 0 | 10 | 25 | 50 | 100
  budget?: number
  estimate: number
  verified?: {
    donations?: number
  }
  support?: {
    login: string
    at: number
    count: number
    monthly: number
    sponsors?: Sponsor[]
  }
}
/** What the service does at each level of the monthly budget (sites/fleet/README.md). */
const modes = {
  100: ["Normal", "Up to three database connections per fleet."],
  50: ["Reduced", "Daily limits are halved."],
  25: ["Limited", "Two database connections per fleet. New fleets expire after three idle days."],
  10: ["Existing fleets only", "New fleets are paused. One database connection per fleet."],
  0: ["Paused", "Fleets are paused. Their owners can still delete them."],
}
const money = (cents: number) => `$${(cents / 100).toFixed(2)}`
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
  const people = support?.sponsors ?? []
  const cost = data?.updated ? data.estimate : billing?.fixed
  const received = account && !stale ? data?.verified?.donations : undefined

  const ceiling = billing?.ceiling ?? data?.budget
  const figures: [string, string | number | undefined][] = [
    [data?.updated ? "Estimated cost this month" : "Fixed cost per month", cost && money(cost)],
    ["Donations received this month", received === undefined ? undefined : money(received)],
    ["Monthly pledges", support && money(support.monthly)],
    ["Recurring sponsors", support?.count],
    ["Spending limit per month", ceiling && money(ceiling)],
    [
      "HTTP calls left today",
      data
        ? `${data.httpRemaining.toLocaleString("en-US")} of ${data.httpLimit.toLocaleString("en-US")}`
        : undefined,
    ],
    [
      "Database time left today",
      data?.tcpSeconds === undefined ? undefined : `${(data.tcpSeconds / 3600).toFixed(1)} hours`,
    ],
  ]

  return (
    <section id="funding" aria-label="Sponsors and costs" className="mt-12 scroll-mt-20">
      <div className="flex flex-wrap items-center justify-between gap-4">
        <h2 className="text-xl font-semibold tracking-tight">Sponsors and costs</h2>
        {account ? (
          <a
            className={`${buttonVariants({ variant: "primary", size: "sm" })} no-underline`}
            href={sponsorHref(account)}
            target="_blank"
            rel="noopener noreferrer"
          >
            Sponsor on GitHub
          </a>
        ) : null}
      </div>
      <p className="mt-2 text-sm leading-relaxed text-muted">
        Free infra runs on a small monthly budget shared by every fleet. As it runs down, the daily
        limits shrink, then new fleets are paused, then all of them until the next month.{" "}
        {account
          ? "Sponsors help pay for hosting. They get no extra capacity."
          : data
            ? "Sponsorships are not open yet, so there is nothing to pay or donate."
            : null}
      </p>

      <div aria-live="polite" className="mt-4 text-sm">
        {data ? (
          <>
            {stale ? (
              <p role="alert" className="mb-3 font-medium">
                These figures are out of date. They are the last ones reported.
              </p>
            ) : null}
            <p>
              <strong>Status: {modes[data.percent][0]}.</strong> {modes[data.percent][1]}
            </p>
            {received !== undefined && cost ? (
              <progress
                aria-label="Hosting cost covered by donations"
                className="mt-3 block h-2 w-full overflow-hidden rounded-full [&::-webkit-progress-bar]:bg-default [&::-webkit-progress-value]:bg-accent [&::-moz-progress-bar]:bg-accent"
                value={Math.min(received, cost)}
                max={cost}
              />
            ) : null}
            <dl className="mt-3 border-t border-separator">
              {figures.map(([label, value]) =>
                value === undefined ? null : (
                  <div
                    key={label}
                    className="flex justify-between gap-4 border-b border-separator py-2"
                  >
                    <dt className="text-muted">{label}</dt>
                    <dd className="text-right tabular-nums">{value}</dd>
                  </div>
                ),
              )}
            </dl>
            {billing ? (
              <p className="mt-2 text-muted">
                {data.updated
                  ? "Billing data is incomplete, so these are the last reported figures."
                  : billing.workers === "no_current_period" &&
                      billing.durable_objects === "no_current_period"
                    ? "Usage-based costs appear when the billing period starts."
                    : "Usage-based costs are unavailable right now."}
              </p>
            ) : null}
            {data.updated ? (
              <p className="mt-2 text-muted">Costs updated {stamp(data.updated)}.</p>
            ) : null}
          </>
        ) : (
          <p className="text-muted">
            {data === null
              ? "The current figures are unavailable. Try again later."
              : asked
                ? "Loading the current figures…"
                : "The current figures are not loaded yet."}
          </p>
        )}
      </div>

      {people.length > 0 ? (
        <>
          <h3 className="mt-5 text-sm font-semibold">Public sponsors</h3>
          <ul className="m-0 mt-2 flex list-none flex-wrap gap-x-5 gap-y-1 p-0 text-sm">
            {people.map((person) => (
              <li key={person.login}>
                <a
                  className="break-all text-link"
                  href={`https://github.com/${encodeURIComponent(person.login)}`}
                  target="_blank"
                  rel="noopener"
                >
                  {person.login}
                </a>{" "}
                <span className="text-muted">
                  {person.gift ? "one-time" : `${money(person.monthly)} a month`}
                </span>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      <button
        type="button"
        disabled={asked}
        onClick={refresh}
        className={`${buttonVariants({ variant: "secondary", size: "sm" })} mt-4`}
      >
        {asked ? "Loading…" : data ? "Refresh" : "Load figures"}
      </button>
    </section>
  )
}
