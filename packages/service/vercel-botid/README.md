# emulates/vercel-botid

> **Vercel BotID emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/vercel-botid).

A stateful emulator for [Vercel BotID](https://vercel.com/docs/botid): the client challenge script (`GET /v1/challenge`), proxied challenge endpoints (`GET`/`POST`/`OPTIONS /v1/proxy/*`), and server-side bot verdict checks (`POST /v1/is-bot?v=3`).

> [!NOTE]
> **Best-guess contract (not live-oracle-verified):** Vercel BotID has no public sandbox and requires a deployed Vercel project. The request/response wire shapes and `401` auth refusal envelope are derived from `botid@1.5.11` and public Vercel documentation, not captured from a live oracle.

## Install

```sh
npm install -D emulates
npx emulates-vercel-botid serve
```

## Usage

Point `botid` at the emulator by setting `OVERRIDE_BOTID_SERVER_URL` to the local server URL:

```ts
import { createServer } from "emulates/vercel-botid/server"

const server = await createServer()
try {
  // Set OVERRIDE_BOTID_SERVER_URL = server.url in your app or test process.
  const response = await fetch(`${server.url}/v1/is-bot?v=3`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-vercel-oidc-token": "fake-oidc-token",
    },
    body: JSON.stringify({
      method: "POST",
      path: "/api/checkout",
      checkLevel: "basic",
    }),
  })
  console.log(await response.json())
} finally {
  await server.close()
}
```

The standalone CLI `emulates-vercel-botid serve` listens on port `12236` by default.

## Routes

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/v1/challenge` | Serves a deterministic JS challenge shim that completes cleanly. It answers the BotID client (`window.V_C`), which then sends `x-is-human`, `x-path` and `x-method` itself. On a page without the client it wraps `fetch` to attach challenge headers (`x-is-human`, `x-kpsdk-ct`, `x-kpsdk-cd`). |
| `GET`, `POST`, `OPTIONS` | `/v1/proxy/*` | Proxied challenge asset, telemetry exchange, and CORS preflight endpoints. |
| `POST` | `/v1/is-bot?v=3` | Evaluates rules and returns `{ isBot, isVerifiedBot, verifiedBotName?, verifiedBotCategory?, bypassed?, classificationReason?, responseHeadersToSet? }`. Requires `x-vercel-oidc-token`. Reads `headers` as an object or as the `[name, value]` pairs the SDK sends. |

## Admin routes & test controls

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/__admin/verdict` | Inspect the default verdict, `requireChallengeHeaders`, and active rules. |
| `PUT` | `/__admin/verdict` | Set the default verdict (`"human"`, `"bot"`, `"verified_bot"`, or explicit fields) and/or `requireChallengeHeaders`. |
| `GET` | `/__admin/rules` | List scoped verdict rules in evaluation order. |
| `POST` | `/__admin/rules` | Add a rule scoped by `path`, `pathPrefix`, `userAgent`, `userAgentContains`, `headers`, `missingChallengeHeaders`, and optional `count`. |
| `DELETE` | `/__admin/rules` | Clear all rules. |
| `DELETE` | `/__admin/rules/:id` | Delete one rule by ID. |
| `GET` | `/__admin/checks` | Read the check log (optional `?path=` filter). |
| `DELETE` | `/__admin/checks` | Clear the check log. |

When `requireChallengeHeaders: true` is enabled (via `createRuntime({ requireChallengeHeaders: true })` or `PUT /__admin/verdict`), requests carrying the headers set by `/v1/challenge` receive the human verdict while direct requests missing those headers are classified as bots (`classificationReason: "missing_challenge_headers"`).

## Presets

Apply via `runtime.applyPreset(name)` or `POST /__admin/faults`:

- `rate_limited` — HTTP 429 on `CheckBotId` with `retry-after: 1`
- `server_error` — HTTP 500 on `CheckBotId`
- `unavailable` — HTTP 503 on `CheckBotId`
- `timeout` — holds `CheckBotId` for 30s before dropping
- `connection_drop` — drops the connection immediately
- `slow` — delays `CheckBotId` by 500ms

## Namespace carriers

Namespaces are selected via `x-emulates-namespace`, the `/__admin/ns/<name>/` path prefix, or credential mapping (`PUT /__admin/credentials`) keyed on the `x-vercel-oidc-token` header.

## Deliberately not modelled

- Real bot detection heuristics, fingerprinting, or Kasada challenge internals
- Cryptographic verification of Vercel OIDC JWTs
- Vercel dashboard analytics or Firewall rule configuration

## API

### `emulates/vercel-botid`

- `VercelBotIdAPI` — Fetch-compatible emulator class with `getConfig`, `setDefaultVerdict`, `addRule`, `listRules`, `deleteRule`, `clearRules`, `listChecks`, `clearChecks`, and `reset`.
- `createRuntime` — wraps `VercelBotIdAPI` with isolated namespaces, virtual clock, fault presets, and `/__admin` routes.
- `VERCEL_BOTID_NAMESPACE` — default namespace name (`"vercel-botid"`).
- `VERCEL_BOTID_PRESETS` — built-in fault presets map.
- `CHALLENGE_HEADERS` — client challenge header names recognized on `POST /v1/is-bot`.
- `credential` — extracts `x-vercel-oidc-token` for namespace credential mapping.
- `document`, `operationIds`, and `supportedOperationIds` — generated from [openapi.yaml](./openapi.yaml) and summarized in [SUPPORT.md](./SUPPORT.md).

### `emulates/vercel-botid/server`

- `createServer` — starts a local Node/Bun HTTP server wrapping `createRuntime`.
- `serveTarget` — CLI target metadata for `emulates-vercel-botid serve`.
- `DEFAULT_PORT` — default CLI port (`12236`).
