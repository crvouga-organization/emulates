import type { Meta, StoryObj } from "@storybook/html-vite"
import { waitFor } from "storybook/test"
import { CATEGORIES } from "../../../docs/src/lib/categories.js"

/**
 * The docs site (`sites/docs`, Astro): every page and page template, framed from the site itself.
 * Published, this catalog lives at `/storybook/` inside the docs site, so the frames load the real
 * pages from the same origin. Under `storybook dev` they load `bun run --cwd sites/docs dev`
 * (http://localhost:4321; `STORYBOOK_DOCS_URL` overrides it). Astro components render only
 * inside Astro, so a component is catalogued through the page and section that shows it.
 */
export default {
  title: "Docs site/Pages",
  parameters: {
    layout: "fullscreen",
    sources: [
      "sites/docs/src/pages/index.astro",
      "sites/docs/src/pages/fleet.astro",
      "sites/docs/src/ui/hosted-fleet.tsx",
      "sites/docs/src/ui/funding.tsx",
      "sites/docs/src/pages/tour.astro",
      "sites/docs/src/pages/why.astro",
      "sites/docs/src/pages/coverage.astro",
      "sites/docs/src/pages/identity.astro",
      "sites/docs/src/pages/identity/social-card.astro",
      "sites/docs/src/pages/404.astro",
      "sites/docs/src/pages/docs/index.astro",
      "sites/docs/src/pages/docs/[...slug].astro",
      "sites/docs/src/pages/services/index.astro",
      "sites/docs/src/pages/services/[name].astro",
      "sites/docs/src/pages/categories/[slug].astro",
      "sites/docs/src/pages/examples/index.astro",
      "sites/docs/src/pages/examples/medical-testing.astro",
      "sites/docs/src/pages/examples/free-infra.astro",
      "sites/docs/src/layouts/Base.astro",
      "sites/docs/src/ui/site-shell.tsx",
      "sites/docs/src/ui/search.tsx",
      "sites/docs/src/ui/catalog.tsx",
      "sites/docs/src/ui/coverage.tsx",
      "sites/docs/src/ui/guide.tsx",
      "sites/docs/src/ui/docs-index.tsx",
      "sites/docs/src/ui/identity.tsx",
      "sites/docs/src/ui/social-card.tsx",
      "sites/docs/src/ui/not-found.tsx",
      "sites/docs/src/ui/primitives.tsx",
      "sites/docs/src/ui/service-card.tsx",
      "sites/docs/src/ui/code.tsx",
      "sites/docs/src/ui/install.tsx",
      "sites/docs/src/ui/prose.tsx",
    ],
  },
} satisfies Meta

const DOCS = (
  import.meta.env.STORYBOOK_DOCS_URL ?? (import.meta.env.DEV ? "http://localhost:4321" : "")
).replace(/\/$/, "")

/** `docs/GETTING_STARTED.md` → `getting-started`, as the docs site names its guides. */
const GUIDES = Object.keys(import.meta.glob("../../../../docs/*.md"))
  .map((path) =>
    (path.split("/").pop() ?? "").replace(/\.md$/, "").toLowerCase().replace(/_/g, "-"),
  )
  .sort()

const SERVICES = Object.keys(import.meta.glob("../../../../packages/service/*/README.md"))
  .map((path) => path.split("/").at(-2) ?? "")
  .sort()

/** The docs site at `path`, with an optional fixed viewport for interactive sections. */
function site(path: string, expand = true): HTMLElement {
  const iframe = document.createElement("iframe")
  iframe.title = `Docs site ${path}`
  iframe.src = `${DOCS}${path}`
  iframe.style.cssText = `display:block;width:100%;border:0;height:${Math.max(window.innerHeight, 600)}px`
  if (!expand) return iframe
  iframe.addEventListener("load", () => {
    try {
      const doc = iframe.contentDocument
      if (!doc) return
      const grow = () => {
        iframe.style.height = `${Math.max(window.innerHeight, doc.documentElement.scrollHeight)}px`
      }
      grow()
      new ResizeObserver(grow).observe(doc.documentElement)
    } catch {
      // Another origin (the Astro dev server): the frame keeps the canvas height and scrolls.
    }
  })
  return iframe
}

const at = (path: string): StoryObj => ({ render: () => site(path) })

export const Home: StoryObj = at("/")
export const HostedFleet: StoryObj = at("/fleet")

// Exercise the built island without creating real fleets. In dev Astro runs on a
// separate origin, so only the initial page can be shown there.
function fleetState(
  state:
    | "pending"
    | "ready"
    | "limited"
    | "failed"
    | "deleted"
    | "expired"
    | "delete-error"
    | "deleting"
    | "admin"
    | "inbox"
    | "inbox-empty"
    | "inbox-error",
): StoryObj {
  return {
    ...at("/fleet"),
    async play({ canvasElement }) {
      const frame = canvasElement.querySelector("iframe")
      if (!frame || new URL(frame.src).origin !== location.origin) return
      const create = await waitFor(
        () => {
          const button = frame.contentDocument?.querySelector<HTMLButtonElement>(
            "astro-island:not([ssr]) [aria-label='Hosted fleet'] button",
          )
          if (!button) throw new Error("Waiting for the fleet launcher")
          return button
        },
        { timeout: 10000 },
      )
      const target = frame.contentWindow
      if (!target) throw new Error("Missing docs frame")
      target.fetch = async (input, init) => {
        const url = String(input instanceof Request ? input.url : input)
        if (url.endsWith("/outbox")) {
          if (state === "inbox-error") return new Response(null, { status: 503 })
          if (state === "inbox-empty") return Response.json({ messages: [] })
          return Response.json({
            messages: url.includes("/resend/")
              ? [
                  {
                    id: "email-1",
                    from: "App <app@example.com>",
                    to: ["you@example.com"],
                    subject: "Welcome to the free fleet",
                    text: "This email was captured. It was never delivered.",
                    createdAt: "2026-01-01T00:00:02.000Z",
                  },
                ]
              : [
                  {
                    id: "SM1",
                    kind: "verify",
                    to: "+15005550006",
                    body: "Your verification code is: 482913",
                    code: "482913",
                    createdAt: "2026-01-01T00:00:01.000Z",
                  },
                ],
          })
        }
        if (url.endsWith("/emails") || url.endsWith("/Messages.json"))
          return Response.json({ id: "sent" }, { status: 201 })
        if (init?.method === "DELETE") {
          if (state === "deleting") return new Promise<Response>(() => {})
          return new Response(null, {
            status: state === "expired" ? 404 : state === "delete-error" ? 503 : 204,
          })
        }
        if (state === "pending") return new Promise<Response>(() => {})
        if (state === "limited" || state === "failed")
          return new Response(null, { status: state === "limited" ? 429 : 503 })
        return Response.json({
          id: "example",
          adminToken: "example",
          urls: {
            stripe: "https://example.invalid/f/example/stripe",
            resend: "https://example.invalid/f/example/resend",
            twilio: "https://example.invalid/f/example/twilio",
          },
        })
      }
      create.click()
      const waitText = (text: string) =>
        waitFor(() => {
          if (!frame.contentDocument?.body.textContent?.includes(text))
            throw new Error(`Expected ${text}`)
        })
      if (state === "pending") return waitText("Creating…")
      if (state === "limited") return waitText("Request limit reached")
      if (state === "failed") return waitText("Could not create")
      await waitText("Copy base URL")
      if (state === "admin")
        frame.contentDocument
          ?.querySelector<HTMLElement>("[aria-label='Hosted fleet'] summary")
          ?.click()
      if (state === "inbox" || state === "inbox-empty" || state === "inbox-error") {
        const button = (label: string) =>
          Array.from(frame.contentDocument?.querySelectorAll("button") ?? []).find(
            (item) => item.textContent === label,
          )
        button(state === "inbox" ? "Send test email" : "Refresh")?.click()
        await waitText(
          {
            inbox: "482913",
            "inbox-empty": "Nothing sent yet.",
            "inbox-error": "Could not reach the inbox",
          }[state],
        )
        frame.contentDocument
          ?.querySelector("[aria-label='Captured inbox']")
          ?.scrollIntoView({ block: "center" })
      }
      if (
        state === "deleted" ||
        state === "expired" ||
        state === "delete-error" ||
        state === "deleting"
      ) {
        target.confirm = () => true
        const remove = Array.from(frame.contentDocument?.querySelectorAll("button") ?? []).find(
          (item) => item.textContent === "Delete fleet",
        )
        remove?.click()
        await waitText(
          {
            deleted: "Fleet deleted.",
            expired: "This fleet has expired",
            "delete-error": "Could not delete",
            deleting: "Deleting…",
          }[state],
        )
      }
    },
  }
}
export const FleetCreating = fleetState("pending")
export const FleetReady = fleetState("ready")
export const FleetLimited = fleetState("limited")
export const FleetUnavailable = fleetState("failed")
export const FleetDeleted = fleetState("deleted")
export const FleetExpired = fleetState("expired")
export const FleetDeleting = fleetState("deleting")
export const FleetDeleteFailed = fleetState("delete-error")
export const FleetAdmin = fleetState("admin")
export const FleetInbox = fleetState("inbox")
export const FleetInboxEmpty = fleetState("inbox-empty")
export const FleetInboxUnavailable = fleetState("inbox-error")
export const FleetOnAPhone: StoryObj = {
  ...fleetState("ready"),
  globals: { viewport: { value: "phone", isRotated: false } },
}
export const Tour: StoryObj = at("/tour")
export const CatalogSection: StoryObj = at("/tour#catalog")
export const FleetsSection: StoryObj = at("/tour#fleets")
export const InProcessSection: StoryObj = at("/tour#in-process")
export const AdminControlsSection: StoryObj = at("/tour#admin-controls")
export const NotificationsSection: StoryObj = at("/tour#notifications")
export const Why: StoryObj = at("/why")
export const Coverage: StoryObj = at("/coverage")
/** The coverage table sorted by its Operations column, most covered first (`?sort=&dir=`). */
export const CoverageSorted: StoryObj = at("/coverage?sort=coverage&dir=desc")
export const Identity: StoryObj = at("/identity")
export const SocialCard: StoryObj = at("/identity/social-card")
/** Tagged `expect-404`: `verify` lets the page's own 404 status through. */
export const NotFound: StoryObj = { ...at("/this-page-does-not-exist"), tags: ["expect-404"] }
export const Guides: StoryObj = at("/docs")

/** A guide (`docs/*.md` rendered by `docs/[...slug].astro`); pick any guide in Controls. */
export const Guide: StoryObj<{ guide: string }> = {
  args: { guide: GUIDES.includes("getting-started") ? "getting-started" : (GUIDES[0] ?? "") },
  argTypes: { guide: { control: "select", options: GUIDES } },
  render: ({ guide }) => site(`/docs/${guide}`),
}

export const Services: StoryObj = at("/services")
/** The catalog filtered to one category and the featured emulators. */
export const ServicesFiltered: StoryObj = at("/services?category=payments&featured=1")
/** The catalog's empty state: a query nothing matches. */
export const ServicesNoMatch: StoryObj = at("/services?q=nothing-matches-this-query")

/** A category's page (`categories/[slug].astro`): its emulators, scaffolds and the other categories. */
export const Category: StoryObj<{ category: string }> = {
  args: { category: "payments" },
  argTypes: {
    category: {
      control: "select",
      options: Object.keys(CATEGORIES),
    },
  },
  render: ({ category }) => site(`/categories/${category}`),
}

/** A service's page (`services/[name].astro`); pick any emulator in Controls. */
export const Service: StoryObj<{ service: string }> = {
  args: { service: "stripe" },
  argTypes: { service: { control: "select", options: SERVICES } },
  render: ({ service }) => site(`/services/${service}`),
}

/** An infrastructure emulator's page, which adds the in-browser SQL console. */
export const SqlService: StoryObj = at("/services/postgres")

export const Examples: StoryObj = at("/examples")
export const MedicalTestingExample: StoryObj = at("/examples/medical-testing")
export const FreeInfraExample: StoryObj = at("/examples/free-infra")

export const HomeOnAPhone: StoryObj = {
  ...at("/"),
  globals: { viewport: { value: "phone", isRotated: false } },
}

export const MedicalTestingExampleOnAPhone: StoryObj = {
  render: () => site("/examples/medical-testing", false),
  globals: { viewport: { value: "phone", isRotated: false } },
}

function budgetState(percent: number, kind = "reported"): StoryObj {
  return {
    ...at("/fleet#funding"),
    async play({ canvasElement }) {
      const frame = canvasElement.querySelector("iframe")
      if (!frame || new URL(frame.src).origin !== location.origin) return
      const button = await waitFor(
        () => {
          const item = frame.contentDocument?.querySelector<HTMLButtonElement>(
            "astro-island:not([ssr]) #funding button",
          )
          if (!item) throw Error("Waiting for hosting budget")
          return item
        },
        { timeout: 10000 },
      )
      const target = frame.contentWindow
      if (!target) throw Error()
      const now = Date.now() - (kind === "stale" ? 172800000 : 0)
      target.fetch = async () =>
        kind === "offline"
          ? new Response(null, { status: 503 })
          : Response.json({
              percent,
              sampled: now,
              httpRemaining: 200 * percent,
              httpLimit: 300 * percent,
              tcpLimit: Math.floor((4096 * percent) / 100) * 16,
              tcpSeconds: Math.floor((3500 * percent) / 100) * 16,
              retentionDays: 45,
              billing:
                kind === "no-period" || kind === "partial"
                  ? {
                      checked: now,
                      workers: "no_current_period",
                      durable_objects: kind === "partial" ? "available" : "no_current_period",
                      fixed: 900,
                      ceiling: 2500,
                    }
                  : undefined,
              ...(kind === "unknown" || kind === "no-period"
                ? {}
                : {
                    updated: now,
                    budget: 2500,
                    dailyCents: percent === 0 ? 0 : 40,
                    durationPerDay: percent === 50 ? 2400 : undefined,
                    projected: percent === 50 ? 2750 : 2100,
                    lag: 100,
                    goal: 30000,
                    estimate:
                      percent >= 50 ? 1000 : percent === 25 ? 1900 : percent === 10 ? 2300 : 2500,
                    verified: { asOf: now, donations: 1200, reserve: 6000, active: 310 },
                    support: { at: now, monthly: 1500, count: 3, gifts: 500 },
                  }),
            })
      button.click()
      await waitFor(() => {
        if (
          !frame.contentDocument
            ?.querySelector("#funding")
            ?.textContent?.includes(
              kind === "offline"
                ? "Hosting status is unavailable"
                : kind === "no-period"
                  ? "when the billing period starts"
                  : kind === "partial"
                    ? "last reported figures"
                    : "HTTP calls left",
            )
        )
          throw Error("Budget pending")
      })
    },
  }
}
export const HostingBudget = budgetState(100)
export const HostingPaced = budgetState(50)
export const HostingLimited = budgetState(25)
export const HostingExistingOnly = budgetState(10)
export const HostingPaused = budgetState(0)
export const HostingStale = budgetState(100, "stale")
export const HostingUnknown = budgetState(100, "unknown")
export const HostingNoBillingPeriod = budgetState(100, "no-period")
export const HostingPartialBilling = budgetState(25, "partial")
export const HostingOffline = budgetState(100, "offline")

function fundingState(state: "active" | "paused" | "stale" | "offline" | "covered"): StoryObj {
  return {
    render: () => site("/fleet#funding", false),
    async play({ canvasElement }) {
      const frame = canvasElement.querySelector("iframe")
      if (!frame || new URL(frame.src).origin !== location.origin) return
      const button = await waitFor(
        () => {
          const refresh = frame.contentDocument?.querySelector<HTMLButtonElement>(
            "astro-island:not([ssr]) #funding button",
          )
          if (!refresh) throw Error("Waiting for funding")
          return refresh
        },
        { timeout: 10000 },
      )
      const target = frame.contentWindow
      if (!target) throw Error("Missing docs frame")
      const now = Date.now()
      const updated = state === "stale" ? now - 48 * 3600000 : now
      const usage = {
        sampled: now,
        percent: 100,
        httpRemaining: 30000,
        httpLimit: 30000,
        tcpSeconds: 38400,
      }
      const snapshot =
        state === "paused"
          ? {
              ...usage,
              billing: {
                fixed: 900,
                ceiling: 2500,
                workers: "no_current_period",
                durable_objects: "no_current_period",
              },
            }
          : {
              ...usage,
              updated,
              login: "crvouga-organization",
              estimate: 900,
              budget: 2500,
              projected: 980,
              dailyCents: 80,
              lag: 50,
              verified: { donations: state === "covered" ? 1200 : 600, spent: 900, reserve: 1800 },
              support: {
                login: "crvouga-organization",
                at: updated,
                count: 2,
                monthly: 600,
                gifts: 300,
                sponsors: [
                  { login: "example-orbit", monthly: 500 },
                  { login: "example-fern", monthly: 300, gift: true },
                ],
              },
            }
      target.fetch = async () =>
        state === "offline" ? new Response(null, { status: 503 }) : Response.json(snapshot)
      button.click()
      await waitFor(() => {
        const panel = frame.contentDocument?.querySelector("#funding")
        const link = panel?.querySelector("a")
        const enabled = state !== "paused" && state !== "offline"
        if (
          !panel?.textContent.includes(state === "offline" ? "unavailable" : "HTTP calls") ||
          (enabled
            ? link?.getAttribute("href") !== "https://github.com/sponsors/crvouga-organization"
            : link) ||
          !!panel.querySelector("progress") !== (state === "active" || state === "covered") ||
          panel.textContent.includes("example-fern") !== (state === "active" || state === "covered")
        )
          throw Error("Unexpected funding state")
        if (state === "covered") panel.querySelector("summary")?.click()
        panel.scrollIntoView({ block: "center" })
      })
    },
  }
}

export const FundingActive = fundingState("active")
export const FundingPaused = fundingState("paused")
export const FundingStale = fundingState("stale")
export const FundingOffline = fundingState("offline")
export const FundingCovered = fundingState("covered")
