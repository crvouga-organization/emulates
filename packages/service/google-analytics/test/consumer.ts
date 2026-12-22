import type { GA4Event, GoogleAdsConversion, ValidationMessage } from "../src/index.js"

export type FetchLike = (input: string | URL | Request, init?: RequestInit) => Promise<Response>

export interface SimulatedBrowserOptions {
  /** Base URL of the Google Analytics emulator (e.g. `http://127.0.0.1:12237` or `https://analytics.test`). */
  emulatorUrl: string
  /** Page URL (`window.location.href`). */
  pageUrl: string
  /** Document title (`document.title`). */
  title?: string
  /** Initial `document.cookie` string (e.g. `_ga=GA1.1.111.222`). */
  initialCookie?: string
  /** Fetch implementation routed to the emulator. */
  fetch: FetchLike
}

export interface SimulatedBrowser {
  window: {
    dataLayer: unknown[]
    gtag: (...args: unknown[]) => void
    location: { href: string; search: string }
    document: { cookie: string; title: string }
    fetch: FetchLike
    atob: typeof atob
  }
  /** Every raw cookie assignment performed by `gtag.js` via `document.cookie = ...`. */
  cookieWrites: string[]
  /** Current cookie string. */
  getCookie: () => string
  /** Fetch and execute `/gtag/js?id=...` in this simulated window. */
  loadGtag: (id: string) => Promise<void>
  /** Wait for all in-flight `fetch` calls dispatched by `gtag.js` to settle. */
  flush: () => Promise<void>
}

/**
 * Minimal browser `window` + `document` environment for executing the emulator's `/gtag/js`
 * script without a full DOM engine. Tracks every `document.cookie` write and awaits all
 * dispatched `fetch` calls.
 */
export const createSimulatedBrowser = (options: SimulatedBrowserOptions): SimulatedBrowser => {
  const cookies = new Map<string, string>()
  if (options.initialCookie) {
    for (const pair of options.initialCookie.split(";")) {
      const idx = pair.indexOf("=")
      if (idx !== -1) {
        cookies.set(pair.slice(0, idx).trim(), pair.slice(idx + 1).trim())
      }
    }
  }

  const cookieWrites: string[] = []
  const pending: Promise<unknown>[] = []
  const parsedUrl = new URL(options.pageUrl)

  const documentObj = {
    title: options.title ?? "Test Page",
    get cookie(): string {
      return [...cookies.entries()].map(([k, v]) => `${k}=${v}`).join("; ")
    },
    set cookie(raw: string) {
      cookieWrites.push(raw)
      const first = raw.split(";")[0] ?? ""
      const idx = first.indexOf("=")
      if (idx !== -1) {
        cookies.set(first.slice(0, idx).trim(), first.slice(idx + 1).trim())
      }
    },
  }

  const trackedFetch: FetchLike = (input, init) => {
    const req =
      input instanceof Request
        ? input
        : new Request(String(input), {
            ...init,
            headers: {
              origin: parsedUrl.origin,
              ...(init?.headers ? Object.fromEntries(new Headers(init.headers).entries()) : {}),
            },
          })
    const promise = options.fetch(req)
    pending.push(promise.catch(() => undefined))
    return promise
  }

  const dataLayer: unknown[] = []
  const windowObj = {
    dataLayer,
    gtag: function gtag(..._args: unknown[]) {
      // Mirrors the standard Google tag snippet: `function gtag(){dataLayer.push(arguments);}`
      // biome-ignore lint/complexity/noArguments: testing real gtag snippet semantics
      dataLayer.push(arguments)
    },
    location: {
      href: parsedUrl.href,
      search: parsedUrl.search,
    },
    document: documentObj,
    fetch: trackedFetch,
    atob,
  }

  const loadGtag = async (id: string): Promise<void> => {
    const base = options.emulatorUrl.replace(/\/+$/, "")
    const res = await options.fetch(new Request(`${base}/gtag/js?id=${encodeURIComponent(id)}`))
    if (!res.ok) {
      throw new Error(`Failed to load /gtag/js?id=${id}: HTTP ${res.status}`)
    }
    const source = await res.text()
    const runner = new Function("window", "document", "fetch", "atob", source)
    runner(windowObj, documentObj, trackedFetch, atob)
  }

  const flush = async (): Promise<void> => {
    while (pending.length > 0) {
      const batch = pending.splice(0, pending.length)
      await Promise.all(batch)
    }
  }

  return {
    window: windowObj,
    cookieWrites,
    getCookie: () => documentObj.cookie,
    loadGtag,
    flush,
  }
}

/** Consumer client helpers for Measurement Protocol, direct hits, and admin readback. */
export const createAnalyticsConsumer = (baseUrl: string, fetchImpl: FetchLike) => {
  const base = baseUrl.replace(/\/+$/, "")

  return {
    async sendMeasurementProtocol(
      measurementId: string,
      apiSecret: string,
      payload: unknown,
    ): Promise<Response> {
      const q = new URLSearchParams({ measurement_id: measurementId, api_secret: apiSecret })
      return fetchImpl(
        new Request(`${base}/mp/collect?${q.toString()}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
      )
    },

    async debugMeasurementProtocol(
      measurementId: string,
      apiSecret: string,
      payload: unknown,
    ): Promise<{ status: number; validationMessages: ValidationMessage[] }> {
      const q = new URLSearchParams({ measurement_id: measurementId, api_secret: apiSecret })
      const res = await fetchImpl(
        new Request(`${base}/debug/mp/collect?${q.toString()}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(payload),
        }),
      )
      const body = (await res.json()) as { validationMessages: ValidationMessage[] }
      return { status: res.status, validationMessages: body.validationMessages }
    },

    async listEvents(query?: Record<string, string>): Promise<GA4Event[]> {
      const q = query ? `?${new URLSearchParams(query).toString()}` : ""
      const res = await fetchImpl(new Request(`${base}/__admin/events${q}`))
      if (!res.ok) throw new Error(`listEvents failed: ${res.status}`)
      const body = (await res.json()) as { events: GA4Event[] }
      return body.events
    },

    async clearEvents(): Promise<number> {
      const res = await fetchImpl(new Request(`${base}/__admin/events`, { method: "DELETE" }))
      if (!res.ok) throw new Error(`clearEvents failed: ${res.status}`)
      const body = (await res.json()) as { deleted: number }
      return body.deleted
    },

    async listConversions(query?: Record<string, string>): Promise<GoogleAdsConversion[]> {
      const q = query ? `?${new URLSearchParams(query).toString()}` : ""
      const res = await fetchImpl(new Request(`${base}/__admin/conversions${q}`))
      if (!res.ok) throw new Error(`listConversions failed: ${res.status}`)
      const body = (await res.json()) as { conversions: GoogleAdsConversion[] }
      return body.conversions
    },

    async clearConversions(): Promise<number> {
      const res = await fetchImpl(new Request(`${base}/__admin/conversions`, { method: "DELETE" }))
      if (!res.ok) throw new Error(`clearConversions failed: ${res.status}`)
      const body = (await res.json()) as { deleted: number }
      return body.deleted
    },
  }
}
