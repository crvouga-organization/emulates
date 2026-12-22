# emulates/google-fonts

> **Google Fonts emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/google-fonts).

An offline emulator for the [Google Fonts CSS2 API](https://developers.google.com/fonts/docs/css2), legacy CSS v1 stylesheets, and static WOFF2 font files (`fonts.googleapis.com` and `fonts.gstatic.com`). Use it for deterministic builds, offline tests, and stable screenshots without contacting Google servers.

## Install

```sh
npm install -D emulates
npx emulates-google-fonts serve
```

## Usage

```ts
import { createServer } from "emulates/google-fonts/server"

const server = await createServer()
try {
  const res = await fetch(`${server.url}/css2?family=Inter:wght@400;700&display=swap`)
  const css = await res.text()
  console.log(res.status, res.headers.get("access-control-allow-origin"), css)
} finally {
  await server.close()
}
```

The standalone CLI `emulates-google-fonts serve` listens on port `8951` by default. Route `https://fonts.googleapis.com` and `https://fonts.gstatic.com` to the server URL in your browser tests, or point `NEXT_FONT_GOOGLE_MOCKED_RESPONSES` at it for Next.js builds.

## Routes

| Method | Path | Behavior |
| --- | --- | --- |
| `GET` | `/css2?family=…&display=swap` | Parses multiple `family` parameters, `wght@`, `ital,wght@`, and weight ranges (`100..900`); validates sorted axis tags and strictly ascending tuples (400 otherwise); emits `@font-face` rules pointing to `/s/…` on the request origin |
| `GET` | `/css?family=…` | Legacy CSS v1 syntax such as `Roboto:400,700\|Open+Sans:400i` |
| `GET` | `/s/{family}/{version}/{file}` | Serves a minimal valid `font/woff2` binary with `Access-Control-Allow-Origin: *` |

All stylesheet, font file, and error responses include `Access-Control-Allow-Origin: *` and `Timing-Allow-Origin: *`.

## Built-in catalog & stand-in mode

The emulator ships with 16 popular open-license families (`Inter`, `Roboto`, `Open Sans`, `Lato`, `Montserrat`, `Poppins`, `Source Sans 3`, `Merriweather`, `JetBrains Mono`, `Fira Code`, `Playfair Display`, `Nunito`, `DM Sans`, `Plus Jakarta Sans`, `Geist`, and `Geist Mono`).

Unknown families return `400` by default so typos are caught. Enable stand-in mode at boot (`createRuntime({ settings: { allowStandIns: true } })`, `emulates-google-fonts serve --allow-stand-ins`) or at runtime via `PUT /__admin/settings` to generate a stand-in font under any requested family name.

## Admin routes

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/__admin/settings` | Read `{ allowStandIns, staticBaseUrl }` |
| `PUT` | `/__admin/settings` | Toggle `allowStandIns` or override `staticBaseUrl` |
| `GET` | `/__admin/families` | List registered font families in the namespace |
| `POST` | `/__admin/families` | Register or update a custom font family |
| `DELETE` | `/__admin/families/:slug` | Remove a font family by slug |

Namespaces are isolated via `x-emulates-namespace` or the `/__admin/ns/<name>/…` path prefix.

## Presets

Apply fault presets with `POST /__admin/faults {"preset": "<name>"}` or `runtime.applyPreset("<name>")`:

- `slow_fonts` — delays WOFF2 responses by 500ms to test `font-display` fallback behavior.
- `slow_stylesheet` — delays `/css2` and `/css` stylesheet responses by 500ms.
- `font_unavailable` — answers `503` on `/s/…` font downloads.
- `stylesheet_unavailable` — answers `503` on `/css2` and `/css`.
- `font_timeout` — drops the connection on `/s/…` font downloads.
- `rate_limited` — returns `429` on stylesheets and font files.

## Deliberately not modelled

- The full Google Fonts catalog (only the 16 built-in families are seeded; add others via `/__admin/families` or enable `allowStandIns`).
- `text=` glyph subsetting and User-Agent format negotiation (`woff` / `ttf` / `eot` — responses always emit `woff2`).
- Real glyph outlines (served `.woff2` files contain a minimal valid WOFF2 binary payload).

## API

- `GoogleFontsAPI`, `GOOGLE_FONTS_NAMESPACE` — Fetch-compatible API class and default namespace.
- `createRuntime`, `GOOGLE_FONTS_PRESETS`, `parseBootSettings` — full emulates service runtime with namespaces, admin routes, clock, and fault presets.
- `DEFAULT_FONT_FAMILIES`, `DEFAULT_SETTINGS`, `UNICODE_RANGES`, `createStandInFamily`, `normalizeFamilyInput`, `slugifyFamily` — built-in catalog and family helpers.
- `parseCss2Family`, `parseCss1Family`, `renderFontFaceCss`, `VALID_DISPLAY_VALUES` — CSS2 / CSS1 parsers and `@font-face` renderer.
- `MINIMAL_WOFF2` — embedded 60-byte valid WOFF2 binary payload.
- `document`, `operationIds`, `supportedOperationIds` — generated from [`openapi.yaml`](./openapi.yaml) and summarized in [`SUPPORT.md`](./SUPPORT.md).
- `emulates/google-fonts/server` exports `createServer`, `serveTarget`, and `DEFAULT_PORT`.
