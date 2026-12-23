# emulates/embeds

> **Generic Embeds emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/embeds).

A configurable local stand-in for small third-party embeds — trust seals, review badges, iframe widgets, and loader scripts — so browser and layout tests never hit live vendor hosts or hide broken embed URLs behind blank mocks.

## Install

```sh
npm install -D emulates
npx emulates-embeds serve
```

## Usage

Route third-party embed hosts in your browser or test runner to `server.url` and configure the embed paths you expect your page to load:

```ts
import { createServer } from "emulates/embeds/server"

const server = await createServer({
  embeds: [
    {
      path: "/badges/trust.svg",
      kind: "image",
      format: "svg",
      width: 180,
      height: 52,
      text: "Trusted Merchant",
    },
    {
      path: "/widgets/reviews.html",
      kind: "iframe",
      width: 360,
      height: 280,
      text: "Customer Reviews",
      message: { type: "RESIZE_HEIGHT", height: 280 },
    },
    {
      path: "/widgets/reviews.js",
      kind: "script",
      width: 360,
      height: 120,
      iframeSrc: "/widgets/reviews.html",
      messageType: "RESIZE_HEIGHT",
      heightKey: "height",
    },
  ],
})

try {
  const badge = await fetch(`${server.url}/badges/trust.svg`)
  console.log(badge.status, badge.headers.get("content-type"))

  const missing = await fetch(`${server.url}/badges/typo.svg`)
  console.log("unknown path:", missing.status)
} finally {
  await server.close()
}
```

## Routes and seeded defaults

Every non-admin path is matched against the namespace's configured embeds by `(host, path)` with fallback to wildcard `(null, path)`. Unknown paths return `404` so typos in embed URLs are caught. All embed responses include `Access-Control-Allow-Origin: *` and `Cross-Origin-Resource-Policy: cross-origin`.

| Method | Path | Behavior |
| --- | --- | --- |
| `GET` | `/{path}` | Serves the configured SVG/PNG image, iframe HTML page, or loader JavaScript, or `404` if unconfigured |
| `HEAD` | `/{path}` | Returns embed headers (`Content-Type`, `Content-Length`, CORS) without a body |
| `OPTIONS` | `/{path}` | Returns `204` CORS preflight headers |

By default (`seedDefaults: true`), four example embeds are seeded so the service works out of the box:

- `/embed/badge.svg` — `160x48` SVG badge
- `/embed/badge.png` — `160x48` PNG badge
- `/embed/widget.html` — `320x240` iframe page posting `{ type: "RESIZE_HEIGHT", height: 240 }` to `window.parent`
- `/embed/widget.js` — loader script that injects `/embed/widget.html` next to `document.currentScript` (or into `targetSelector`) and resizes the iframe on matching `postMessage` events

### Size a frame the page already has

Some widgets put the iframe in the site's own markup, at zero height, and load a script only to size it. Give that `script` embed a `resizeSelector`. It then inserts nothing and sizes the matching frame that sent the message. Frames served by this emulator report their height again when the script starts, so either may load first.

`messageTypeKey` names the message field compared with `messageType` (default `type`):

```ts
import type { EmbedInput } from "emulates/embeds"

export const embeds: EmbedInput[] = [
  {
    path: "/widgets/reviews.html",
    kind: "iframe",
    height: 280,
    message: { name: "RESIZE_HEIGHT", height: 280 },
  },
  {
    path: "/widgets/reviews.js",
    kind: "script",
    resizeSelector: "#reviews-frame",
    messageType: "RESIZE_HEIGHT",
    messageTypeKey: "name",
  },
]
```

Start with `--no-defaults` or `settings: { seedDefaults: false }` to begin with an empty table.

## Admin routes and namespaces

Namespaces are selected by `x-emulates-namespace` header or `/__admin/ns/<name>/…` path prefix. Every namespace maintains its own embed definitions and request log.

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/__admin/embeds` | List configured embeds in the namespace |
| `PUT` | `/__admin/embeds` | Upsert one embed object or `{ embeds: [...], replace?: boolean }` |
| `DELETE` | `/__admin/embeds` | Remove one embed (`?path=…&host=…`) or clear all embeds when no `path` is given |
| `GET` | `/__admin/embed-requests` | List recorded embed requests (filterable by `?host=` and `?path=`) |
| `DELETE` | `/__admin/embed-requests` | Clear recorded embed requests |

## Fault and delay presets

Apply presets with `POST /__admin/faults {"preset": "<name>"}` or `runtime.applyPreset("<name>")`:

| Preset | Effect |
| --- | --- |
| `slow_embed` | Delays `GET` and `HEAD` embed responses by 500ms |
| `embed_unavailable` | Returns `503 Service Unavailable` with CORS headers |
| `embed_timeout` | Drops the connection on embed requests |
| `embed_not_found` | Returns `404 Not Found` even for configured paths |
| `rate_limited` | Returns `429 Too Many Requests` with `Retry-After: 1` |
| `corrupt_script` | Truncates embed responses to 12 bytes |

## Deliberately not modelled

- Copies of any third-party vendor's real artwork, trademarks, or proprietary widget code.
- Subresource integrity (`integrity` attribute) hashes or vendor-specific authentication tokens.
- Server-side execution of arbitrary third-party JavaScript.

## API

- `EmbedsAPI`, `EMBEDS_NAMESPACE`, `createRuntime`, `EMBEDS_PRESETS`, `parseBootSettings` — in-process Fetch API, runtime with namespaces/admin/presets, and boot settings validator.
- `renderEmbed`, `renderSvg`, `renderPng`, `renderIframeHtml`, `renderLoaderScript` — pure portable asset renderers.
- `DEFAULT_EMBEDS`, `embedStorageKey`, `normalizeHost`, `normalizePath`, `parseEmbedInput` — embed key and input validation helpers.
- `document`, `operationIds`, `supportedOperationIds` — generated OpenAPI contract metadata ([contract](./openapi.yaml), [coverage](./SUPPORT.md)).
- `emulates/embeds/server` exports `createServer`, `serveTarget`, and `DEFAULT_PORT` (`8949`).
