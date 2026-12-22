# emulates/google-tag-manager

> **Google Tag Manager emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/google-tag-manager).

An offline emulator for Google Tag Manager web containers (`/gtm.js` and `/ns.html`). It serves an executable container script that initializes `window.google_tag_manager[id]`, wraps `window[l]` (`dataLayer`), processes pre-existing items in order, pushes `gtm.js`, `gtm.dom`, and `gtm.load`, fires configured tags (`custom_html`, `ga4_event`) on triggers (`page_view`, `history_change`, `custom_event`), invokes `eventCallback` after tags finish, records Consent Mode defaults and updates, and reports every push back to the emulator for test inspection.

## Install

```sh
npm install -D emulates
npx emulates-google-tag-manager serve
```

## Usage

Route `https://www.googletagmanager.com` to the emulator server (for example, via Playwright `page.route` or an app base-URL override):

```ts
import { createServer } from "emulates/google-tag-manager/server"

const server = await createServer()
try {
  // Fetch the default seeded container script (GTM-DEMO01)
  const response = await fetch(`${server.url}/gtm.js?id=GTM-DEMO01`)
  console.log(response.status, response.headers.get("content-type"))

  // Unknown container IDs answer 404
  const missing = await fetch(`${server.url}/gtm.js?id=GTM-UNKNOWN`)
  console.log(missing.status)
} finally {
  await server.close()
}
```

The standalone CLI `emulates-google-tag-manager serve` defaults to port `8950` and seeds container `GTM-DEMO01` with a `page_view` GA4 tag. Pass `--settings '{"containers":[...]}'` or `EMULATES_SETTINGS` to seed custom containers at boot.

## Routes

| Method | Path | Description |
| --- | --- | --- |
| `GET` | `/gtm.js?id=GTM-…&l=dataLayer` | Web container JavaScript runtime (`404` for unknown IDs) |
| `GET` | `/ns.html?id=GTM-…` | No-script iframe fallback HTML (`404` for unknown IDs) |

## Admin routes

Mounted under `/__admin` (or your configured `adminPrefix`):

- `GET /__admin/containers` — list containers in the namespace
- `GET /__admin/containers/:id` — fetch a single container
- `POST /__admin/containers` / `PUT /__admin/containers/:id` — create or update a container with `triggers` and `tags`
- `DELETE /__admin/containers/:id` — remove a container
- `GET /__admin/pushes?containerId=&event=` — read every recorded `dataLayer` push in order
- `POST /__admin/pushes` — ingest a push beacon (called automatically by `/gtm.js`)
- `DELETE /__admin/pushes` — clear recorded pushes, consent entries, and tag fires
- `GET /__admin/consent?containerId=` — read Consent Mode `default`/`update` entries and effective current state
- `GET /__admin/tag-fires?containerId=&tagId=` — inspect executed tags and GA4 event payloads

## Presets & namespaces

- **Fault presets** (`GOOGLE_TAG_MANAGER_PRESETS`): `slow_container`, `container_unavailable`, `rate_limited`, and `connection_drop`.
- **Namespaces**: isolated via the `x-emulates-namespace` header or the `/__admin/ns/<name>/…` path prefix.

## Deliberately not modelled

- The Google Tag Manager web editor UI and workspace publishing workflow.
- Community template gallery sandboxes and server-side GTM (sGTM) containers.
- Outbound network delivery to Google Analytics or third-party ad networks.

## API

- `GoogleTagManagerAPI` — stateful Fetch API implementation backed by SQLite collections (`containers`, `pushes`, `consents`, `tagFires`).
- `GOOGLE_TAG_MANAGER_NAMESPACE` — default namespace constant (`"google-tag-manager"`).
- `createRuntime` — wraps `GoogleTagManagerAPI` with namespaces, clock, snapshots, presets, and `/__admin` routes.
- `GOOGLE_TAG_MANAGER_PRESETS` — built-in fault presets.
- `parseBootSettings` — validates `--settings` / `EMULATES_SETTINGS` boot configuration.
- `DEFAULT_CONTAINER_ID`, `DEFAULT_CONTAINERS` — default seeded container (`GTM-DEMO01`).
- `renderContainerScript`, `renderNoScriptHtml`, `sanitizeDataLayerName` — script and HTML rendering helpers.
- `document`, `operationIds`, `supportedOperationIds` — generated from [openapi.yaml](./openapi.yaml) (coverage in [SUPPORT.md](./SUPPORT.md)).
- `emulates/google-tag-manager/server` exports `createServer`, `serveTarget`, and `DEFAULT_PORT`.
