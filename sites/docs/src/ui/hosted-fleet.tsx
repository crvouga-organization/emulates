import { buttonVariants } from "@heroui/react"
import { useState } from "react"
import { FLEETS_API, type HostedFleet } from "../lib/hosted-fleet.ts"
import { Icon } from "./icon.tsx"

const field = "rounded-md border border-border bg-background px-3 py-2 text-sm"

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
            ? "Fleet ready. Saved data persists in cold storage; unused empty fleets expire after 7 days."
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
          <p className="text-sm text-muted">
            Anyone with one URL can read and change data across this fleet. Keep the URLs and admin
            token private. Reloading clears them from this page.
          </p>
          <details className="mt-4">
            <summary className="cursor-pointer text-sm font-medium">Admin access</summary>
            <p className="my-3 text-sm">
              Save the fleet ID and token securely to reset or delete this fleet later.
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
