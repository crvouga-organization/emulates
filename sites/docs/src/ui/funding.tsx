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
const tiers = ["$1", "$5", "$10", "$25", "$100", "$500"]
// The live report overrides this once SPONSORS_LOGIN is published.
const SPONSOR_ACCOUNT = "crvouga-organization"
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
  if (!modes[data.percent] || !data.sampled) throw Error()
  return data
}

export function Funding() {
  const [data, set] = useState<Snapshot | null>()
  const [asked, setAsked] = useState(false)
  const refresh = useCallback(() => {
    setAsked(true)
    return read().then(set, () => set(null))
  }, [])
  useEffect(() => {
    if (location.hostname === "emulates.dev" && window === window.top) void refresh()
  }, [refresh])
  const account = data?.login || data?.support?.login || SPONSOR_ACCOUNT
  const people = data?.support?.sponsors
  const billing = data?.billing
  const v = data?.verified
  const support = data?.support
  const reserve = v?.reserve
  const stale =
    !!data?.updated &&
    (Date.now() - data.updated > 26 * 3600000 ||
      stamp(data.updated).slice(0, 7) !== stamp(Date.now()).slice(0, 7))
  return (
    <section
      id="funding"
      aria-label="Sponsors and hosting"
      className="my-10 rounded-xl border border-border bg-surface p-5 text-sm"
    >
      <div className="flex flex-wrap items-start justify-between gap-4">
        <div>
          <h2 className="text-xl font-bold">Sponsors</h2>
          <p className="mt-1 max-w-md text-muted">
            Donations keep this hosting free. Everyone gets the same access.
          </p>
        </div>
        <a
          className={`${buttonVariants({ variant: "primary" })} no-underline`}
          href={sponsorHref(account)}
          target="_blank"
          rel="noopener"
        >
          Sponsor
        </a>
      </div>
      <p className="mt-3 text-muted">Suggested monthly amounts: {tiers.join(", ")}. No perks.</p>
      {people && people.length > 0 ? (
        <ul className="mt-4 flex flex-wrap gap-2" aria-label="Public sponsors">
          {people.map((person) => (
            <li key={person.login}>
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
                <span className="font-medium">{person.login}</span>
                <span className="text-xs text-muted">
                  {person.gift ? "one-time" : `${money(person.monthly)}/mo`}
                </span>
              </a>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-4 text-muted">
          {people
            ? "No public sponsors yet. Private sponsors are counted and never named."
            : "Public sponsors show up here. Private sponsors stay unnamed."}
        </p>
      )}
      {support && people && support.count > people.length ? (
        <p className="mt-2 text-xs text-muted">
          {support.count.toLocaleString("en-US")} recurring sponsors. Only public GitHub logins are
          shown.
        </p>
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
            {billing && !data.updated ? (
              <p className="mt-2 text-muted">
                Metered spend is not in a billing period yet. Fixed estimate{" "}
                {money(billing.fixed)}, ceiling {money(billing.ceiling)}.
              </p>
            ) : null}
          </>
        )}
      </div>
      {data?.updated ? (
        <details className="mt-4">
          <summary className="cursor-pointer font-medium">Budget figures</summary>
          {stale ? <p role="alert">Figures are stale. Showing the last reported period.</p> : null}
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
          <button
            type="button"
            onClick={refresh}
            className="mt-3 rounded-md border border-border px-3 py-1.5"
          >
            Refresh figures
          </button>
        </details>
      ) : (
        <button
          type="button"
          onClick={refresh}
          className="mt-3 rounded-md border border-border px-3 py-1.5"
        >
          Refresh figures
        </button>
      )}
    </section>
  )
}
