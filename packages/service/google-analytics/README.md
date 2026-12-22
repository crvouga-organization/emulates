# emulates/google-analytics

> **Google Analytics emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/google-analytics).

An in-process and HTTP emulator for Google Analytics 4 and Google Ads browser tags: `gtag.js`, `/g/collect`, GA4 Measurement Protocol (`/mp/collect` and `/debug/mp/collect`), and Google Ads conversion pixel hits (`/pagead/viewthroughconversion/{id}/` and `/pagead/conversion/{id}/`). It never sends traffic to Google or pollutes live reports.

> [!NOTE]
> Google does not publish a formal specification for the `/g/collect` browser wire encoding. This emulator's `/g/collect` encoding and decoding (`en`, `ep.*`, `epn.*`, `pr1`..`prN`, `gcs`/`gcd`, `_ga`/`_gl`, `gclid`) is a best-guess implementation based on public documentation and common wire conventions, and has not been live-oracle-verified against production Google Analytics traffic.

## Install

```sh
npm install -D emulates
npx emulates-google-analytics serve
```

## Usage

```ts
import { createServer } from "emulates/google-analytics/server"

const server = await createServer()
try {
  // Send a GA4 Measurement Protocol event
  await fetch(
    `${server.url}/mp/collect?measurement_id=G-DEMO123456&api_secret=test_secret`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_id: "123456789.1700000000",
        events: [
          {
            name: "purchase",
            params: {
              currency: "USD",
              value: 29.99,
              items: [{ item_id: "SKU_1", item_name: "Widget", price: 29.99, quantity: 1 }],
            },
          },
        ],
      }),
    },
  )

  // Read back decoded events via the admin API
  const res = await fetch(`${server.url}/__admin/events?measurement_id=G-DEMO123456`)
  console.log(await res.json())
} finally {
  await server.close()
}
```

In browser or end-to-end tests (Playwright, Cypress, etc.), route `https://www.googletagmanager.com/gtag/js`, `https://www.google-analytics.com/g/collect`, and `https://*.g.doubleclick.net/pagead/*` to `server.url`. The served `/gtag/js` script processes `window.dataLayer` commands (`js`, `config`, `event`, `set`, `consent`), honors `send_page_view: false`, preserves `_ga` and `_gl` client IDs, avoids writing cookies when consent is denied while sending `gcs`/`gcd`, carries `gclid` onto GA4 and Google Ads conversion hits, and answers CORS preflights for `fetch` / `sendBeacon`.

## Routes

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/gtag/js?id=G-…` | Executable `gtag.js` shim processing `window.dataLayer` |
| `POST` / `GET` | `/g/collect` | Decodes GA4 hit parameters (query string and/or newline-delimited body) |
| `POST` | `/mp/collect` | GA4 Measurement Protocol (`measurement_id`, `api_secret`) |
| `POST` | `/debug/mp/collect` | Validates Measurement Protocol payloads and returns `validationMessages` |
| `GET` | `/pagead/viewthroughconversion/{id}/` | Records Google Ads view-through conversion hit and returns a 1x1 GIF |
| `GET` | `/pagead/conversion/{id}/` | Records Google Ads conversion hit and returns a 1x1 GIF |

## Admin routes

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/__admin/events` | List decoded GA4 events (filter by `measurement_id`/`tid`, `client_id`/`cid`, `session_id`/`sid`, `event_name`/`en`, `source`) |
| `DELETE` | `/__admin/events` | Clear recorded GA4 events |
| `GET` | `/__admin/conversions` | List recorded Google Ads conversions (filter by `conversion_id`, `label`, `gclid`, `kind`) |
| `DELETE` | `/__admin/conversions` | Clear recorded Google Ads conversions |

Standard emulates admin controls (`/__admin/health`, `/__admin/state`, `/__admin/requests`, `/__admin/faults`, `/__admin/reset`, `/__admin/ui`) are also mounted.

## Fault presets

- `collect_5xx` — `/g/collect` and `/mp/collect` return HTTP 500.
- `rate_limited` — `/mp/collect` returns HTTP 429 with `retry-after: 1`.
- `gtag_unavailable` — `/gtag/js` returns HTTP 503.
- `conversion_5xx` — Google Ads conversion endpoints return HTTP 500.

## Namespace carriers

Namespaces are selected via the `x-emulates-namespace` header, the `/__admin/ns/<name>/…` path prefix, or the Measurement Protocol `api_secret` query parameter mapped through `PUT /__admin/credentials`.

## Deliberately not modelled

- GA4 Data API reporting, audiences, explorations, attribution modelling, and BigQuery export.
- Google Tag Manager container compilation (`gtm.js`).
- Google Ads reporting and campaign management APIs (see `emulates/google-ads`).
- Live verification of `/g/collect` wire parameter encoding against production Google servers.

## API

### `emulates/google-analytics`

- `GoogleAnalyticsAPI` — Fetch-compatible emulator class with `events` and `conversions` collections and `reset()`.
- `GOOGLE_ANALYTICS_NAMESPACE` — Default namespace name (`"google-analytics"`).
- `credential` — Extracts `api_secret` from a request URL for credential-based namespace routing.
- `createRuntime` — Wraps `GoogleAnalyticsAPI` with namespaces, admin routes, fault presets, CORS, and the standard emulates service contract.
- `GOOGLE_ANALYTICS_PRESETS` — Built-in fault presets (`collect_5xx`, `rate_limited`, `gtag_unavailable`, `conversion_5xx`).
- `buildGtagScript` — Builds the executable `gtag.js` shim for a given base URL and optional tag ID.
- `decodeCollectHit`, `decodeCollectRequest`, `decodeConsentParams`, `decodeGA4Item`, `decodeMpConsent`, `extractGclidFromUrl`, `parseGaClientId`, `parseGlClientId`, `validateMeasurementProtocol` — Pure decoding and validation helpers.
- `corsMethodsFor`, `corsPreflightResponse`, `stripNamespacePrefix`, `withCorsHeaders` — CORS helpers.
- `document`, `operationIds`, `supportedOperationIds` — Generated OpenAPI contract metadata ([openapi.yaml](./openapi.yaml), [SUPPORT.md](./SUPPORT.md)).

### `emulates/google-analytics/server`

- `createServer` — Starts an HTTP server wrapping `createRuntime`.
- `serveTarget` — CLI and fleet serve target definition.
- `DEFAULT_PORT` — Default standalone CLI port (`12237`).
