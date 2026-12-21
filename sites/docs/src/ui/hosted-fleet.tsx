import { buttonVariants } from "@heroui/react"
import { useState } from "react"
import {
  FLEETS_API,
  fleetEnv,
  type HostedFleet,
  type InboxMessage,
  inboxMessages,
} from "../lib/hosted-fleet.ts"
import { Icon } from "./icon.tsx"

const field = "rounded-md border border-border bg-background px-3 py-2 text-sm"

const call = (url: string, init: RequestInit = {}) =>
  fetch(url, {
    ...init,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    signal: AbortSignal.timeout(15000),
  })

const TEST_ACCOUNT = `AC${"0".repeat(32)}`

/**
 * What the app sent through Resend and Twilio. Nothing leaves the fleet, so this is the only
 * place the messages appear. It reads on demand, never on a timer: every read is a request
 * against the fleet's daily quota.
 */
export function FleetInbox({ fleet }: { fleet: HostedFleet }) {
  const [messages, setMessages] = useState<InboxMessage[]>()
  const [busy, setBusy] = useState<"" | "refresh" | "email" | "sms">("")
  const [error, setError] = useState("")

  async function refresh() {
    const outboxes = await Promise.all(
      ["resend", "twilio"].map(async (service) => {
        const response = await call(`${FLEETS_API}/${fleet.id}/admin/${service}/outbox`, {
          headers: { Authorization: `Bearer ${fleet.adminToken}` },
        })
        if (response.status === 429) throw new Error("limit")
        if (!response.ok) throw new Error("unavailable")
        return response.json()
      }),
    )
    setMessages(inboxMessages(outboxes[0], outboxes[1]))
  }

  async function run(action: "refresh" | "email" | "sms") {
    setBusy(action)
    setError("")
    try {
      if (action === "email") {
        const response = await call(`${fleet.urls.resend}/emails`, {
          method: "POST",
          headers: { Authorization: "Bearer re_test", "Content-Type": "application/json" },
          body: JSON.stringify({
            from: "App <app@example.com>",
            to: "you@example.com",
            subject: "Welcome to the free fleet",
            text: "This email was captured. It was never delivered.",
          }),
        })
        if (response.status === 429) throw new Error("limit")
        if (!response.ok) throw new Error("unavailable")
      }
      if (action === "sms") {
        const response = await call(
          `${fleet.urls.twilio}/api/2010-04-01/Accounts/${TEST_ACCOUNT}/Messages.json`,
          {
            method: "POST",
            headers: {
              Authorization: `Basic ${btoa(`${TEST_ACCOUNT}:fixture-token`)}`,
              "Content-Type": "application/x-www-form-urlencoded",
            },
            body: new URLSearchParams({
              To: "+15005550006",
              From: "+15005550001",
              Body: "Your code is 123456. Captured, never sent.",
            }),
          },
        )
        if (response.status === 429) throw new Error("limit")
        if (!response.ok) throw new Error("unavailable")
      }
      await refresh()
    } catch (cause) {
      setError(
        cause instanceof Error && cause.message === "limit"
          ? "Request limit reached. Try again later."
          : "Could not reach the inbox. Try again later.",
      )
    } finally {
      setBusy("")
    }
  }

  const ready = fleet.urls.resend && fleet.urls.twilio
  if (!ready) return null
  return (
    <section aria-label="Captured inbox" className="mt-4 border-t border-separator pt-4">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="mr-auto font-medium">Captured inbox</h2>
        <button
          type="button"
          className={buttonVariants({ variant: "secondary", size: "sm" })}
          disabled={!!busy}
          onClick={() => run("email")}
        >
          {busy === "email" ? "Sending…" : "Send test email"}
        </button>
        <button
          type="button"
          className={buttonVariants({ variant: "secondary", size: "sm" })}
          disabled={!!busy}
          onClick={() => run("sms")}
        >
          {busy === "sms" ? "Sending…" : "Send test SMS"}
        </button>
        <button
          type="button"
          className={buttonVariants({ variant: "ghost", size: "sm" })}
          disabled={!!busy}
          onClick={() => run("refresh")}
        >
          {busy === "refresh" ? "Refreshing…" : "Refresh"}
        </button>
      </div>
      <p className="mt-2 text-sm text-muted">
        Email your app sends through Resend and texts it sends through Twilio appear here.
      </p>
      {error ? (
        <p role="alert" className="mt-3 text-sm text-danger">
          {error}
        </p>
      ) : null}
      {messages === undefined ? null : messages.length === 0 ? (
        <p className="mt-3 text-sm">Nothing sent yet.</p>
      ) : (
        <ul className="mt-3 divide-y divide-separator rounded-md border border-border">
          {messages.map((message) => (
            <li key={`${message.channel}-${message.id}`} className="p-3 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded border border-border px-1.5 text-xs uppercase">
                  {message.channel}
                </span>
                <span className="font-medium">{message.title}</span>
                <span className="ml-auto text-muted">to {message.to}</span>
              </div>
              <p className="mt-1 break-words text-muted">{message.body}</p>
              {message.code ? (
                <p className="mt-1">
                  Code <code className="select-all font-mono">{message.code}</code>
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

export function FleetLauncher() {
  const [fleet, setFleet] = useState<HostedFleet>()
  const [service, setService] = useState("stripe")
  const [pending, setPending] = useState(false)
  const [message, setMessage] = useState("")

  async function changeFleet() {
    if (fleet && !window.confirm("Delete this fleet and all its test data?")) return
    setPending(true)
    setMessage("")
    try {
      const response = await fetch(fleet ? `${FLEETS_API}/${fleet.id}` : FLEETS_API, {
        method: fleet ? "DELETE" : "POST",
        headers: fleet ? { Authorization: `Bearer ${fleet.adminToken}` } : {},
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        referrerPolicy: "no-referrer",
        signal: AbortSignal.timeout(15000),
      })
      if (response.status === 429) {
        setMessage("Request limit reached. Try again later.")
        return
      }
      if (fleet && response.status === 404) {
        setFleet(undefined)
        setMessage("This fleet has expired or was already deleted.")
        return
      }
      if (!response.ok) throw new Error()
      if (fleet) {
        setFleet(undefined)
        setMessage("Fleet deleted.")
      } else {
        const created: HostedFleet = await response.json()
        if (!created.id || !created.adminToken || !created.urls?.stripe) throw new Error()
        setService("stripe")
        setFleet(created)
        setMessage(
          created.retentionDays === 0
            ? "Fleet ready. It is kept once it holds data; an empty fleet expires after 7 days."
            : created.retentionDays
              ? `Fleet ready. Expires after ${created.retentionDays} idle days.`
              : "Fleet ready.",
        )
      }
    } catch {
      setMessage(`Could not ${fleet ? "delete" : "create"} the fleet. Try again later.`)
    } finally {
      setPending(false)
    }
  }

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text)
      setMessage(`${label} copied.`)
    } catch {
      setMessage("Clipboard unavailable. Select the value and copy it manually.")
    }
  }

  const url = fleet?.urls[service]
  return (
    <section
      aria-label="Hosted fleet"
      className="my-6 rounded-xl border border-border bg-surface p-5"
    >
      {fleet && url ? (
        <>
          <div className="flex flex-wrap items-center gap-3">
            <label className="font-medium" htmlFor="service">
              Emulator
            </label>
            <select
              className={field}
              id="service"
              value={service}
              onChange={(event) => {
                setService(event.target.value)
                setMessage("")
              }}
            >
              {Object.keys(fleet.urls)
                .sort()
                .map((name) => (
                  <option key={name}>{name}</option>
                ))}
            </select>
          </div>
          <div className="my-4 flex flex-wrap items-center gap-3">
            <code
              className="min-w-0 flex-auto select-all break-all font-mono text-sm"
              data-fleet-url
            >
              {url}
            </code>
            <button
              type="button"
              className={buttonVariants({ variant: "primary" })}
              onClick={() => copy(url, "Base URL")}
            >
              <Icon name="copy" /> Copy base URL
            </button>
          </div>
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <button
              type="button"
              className={buttonVariants({ variant: "secondary" })}
              onClick={() => copy(fleetEnv(fleet), ".env")}
            >
              <Icon name="copy" /> Copy .env
            </button>
            <p className="min-w-0 flex-1 text-sm text-muted">
              Every URL{fleet.databaseUrl ? ", the PostgreSQL connection string" : ""} and the admin
              token. Save it now: reloading this page clears them.
            </p>
          </div>
          <p className="text-sm text-muted">
            Anyone with one of these URLs can read and change the whole fleet. Keep them private and
            use fake data.
          </p>
          <details className="mt-4">
            <summary className="cursor-pointer text-sm font-medium">Admin access</summary>
            <p className="my-3 text-sm">
              You need the fleet ID and token to reset or delete the fleet, or to read its inbox. The
              token cannot be recovered.
            </p>
            <div className="flex flex-wrap items-center gap-3">
              <code className="select-all break-all text-sm">{fleet.id}</code>
              <input
                aria-label="Admin token"
                className={field}
                type="password"
                autoComplete="off"
                readOnly
                value={fleet.adminToken}
                onFocus={(event) => event.target.select()}
              />
              <button
                type="button"
                className={buttonVariants({ variant: "secondary", size: "sm" })}
                onClick={() => copy(fleet.adminToken, "Admin token")}
              >
                Copy admin token
              </button>
            </div>
          </details>
          <FleetInbox fleet={fleet} />
        </>
      ) : null}
      <div
        className={`flex flex-wrap items-center gap-3 ${fleet ? "mt-4 border-t border-separator pt-4" : ""}`}
      >
        <button
          type="button"
          className={buttonVariants({ variant: fleet ? "danger-soft" : "primary" })}
          disabled={pending}
          onClick={changeFleet}
        >
          {fleet
            ? pending
              ? "Deleting…"
              : "Delete fleet"
            : pending
              ? "Creating…"
              : "Create fleet"}
        </button>
        <p role="status" className="text-sm">
          {message}
        </p>
      </div>
    </section>
  )
}
