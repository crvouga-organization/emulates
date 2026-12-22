# emulates/vercel-ai-gateway

> **Vercel AI Gateway emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/vercel-ai-gateway).

Stateful local emulator for the [Vercel AI Gateway](https://vercel.com/docs/ai-gateway) language-model (`POST /v3/ai/language-model`) and OpenAI-compatible chat completions (`POST /v1/chat/completions`) endpoints.

> **Evidence level:** Wire shapes, headers, SSE stream parts, and error envelopes (`authentication_error`, `model_not_found`, `rate_limit_exceeded`) are best-guess from `@ai-sdk/gateway` (`ai-language-model-specification-version: 3`) and the official Vercel AI Gateway documentation. They have **not** been verified against a live paid gateway oracle.

## Install

```sh
npm install -D emulates
npx emulates-vercel-ai-gateway serve
```

## Usage

Point `@ai-sdk/gateway` (`createGateway({ baseURL, apiKey })`) or an OpenAI-compatible client at `server.url` (or inject `runtime.fetch` into a custom `fetch` option):

```ts
import { createServer } from "emulates/vercel-ai-gateway/server"

const server = await createServer()
try {
  // Test setup: script a deterministic answer for a model
  await fetch(`${server.url}/__admin/scripts`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      modelId: "openai/gpt-4o",
      text: "Hello from the emulator",
    }),
  })

  // Application request (AI SDK v3 gateway protocol)
  const res = await fetch(`${server.url}/v3/ai/language-model`, {
    method: "POST",
    headers: {
      authorization: "Bearer fake-gateway-key",
      "content-type": "application/json",
      "ai-language-model-id": "openai/gpt-4o",
      "ai-language-model-streaming": "false",
      "ai-gateway-protocol-version": "0.0.1",
      "ai-gateway-auth-method": "api-key",
    },
    body: JSON.stringify({
      prompt: [{ role: "user", content: [{ type: "text", text: "Say hello" }] }],
    }),
  })
  console.log(await res.json())
} finally {
  await server.close()
}
```

Set `AI_GATEWAY_API_KEY=fake-gateway-key` (or configure custom `apiKeys` at boot) and pass `baseURL: server.url` to `createGateway`. The standalone CLI `emulates-vercel-ai-gateway serve` defaults to port `8948`.

## Routes

| Method | Path | Behavior |
| --- | --- | --- |
| `POST` | `/v3/ai/language-model` | AI SDK v3 language-model calls (`ai-language-model-id`, `ai-language-model-streaming`, `ai-gateway-protocol-version`, `ai-gateway-auth-method`). Returns `content[]`, `finishReason`, `usage`, `warnings`, or SSE stream (`stream-start`, `response-metadata`, `text-start`, `text-delta`, `text-end`, `finish`) when `ai-language-model-streaming: true`. |
| `POST` | `/v1/chat/completions` | OpenAI-compatible chat completions returning `choices[]`, `usage`, or SSE chunks (`data: [DONE]`) when `stream: true`. |

## Auth and models

- Send `Authorization: Bearer fake-gateway-key` (or any key passed in `apiKeys`). Missing or invalid keys return HTTP `401` with `error.type: "authentication_error"`.
- Both `ai-gateway-auth-method: api-key` and `oidc` are accepted.
- Unknown model IDs return HTTP `404` with `error.type: "model_not_found"`. Known models default to `DEFAULT_MODELS` and can be customized via `models` at boot or `POST /__admin/models`.

## Test controls and admin routes

Standard `/__admin/*` routes (health, reset, snapshots, timeline, clock, faults, metrics, body-free request journal at `GET /__admin/requests`, and UI at `GET /__admin/ui`) are included automatically.

Service-specific admin routes (relative to `adminPrefix`, default `/__admin`):

| Method | Path | Purpose |
| --- | --- | --- |
| `POST` | `/__admin/scripts` | Queue a scripted answer (`{ modelId?, promptIncludes?, text, finishReason?, usage?, warnings?, once? }`). Malformed JSON in `text` is returned verbatim so structured-output parse error paths can be tested. |
| `GET` | `/__admin/scripts` | List scripted answers in the namespace. |
| `DELETE` | `/__admin/scripts` | Clear scripted answers in the namespace. |
| `GET` | `/__admin/calls` | Inspect recorded calls (`modelId`, `endpoint`, `streaming`, `prompt`, `promptText`, `responseFormat`, `maxOutputTokens`, `temperature`, `status`, `timestamp`). |
| `DELETE` | `/__admin/calls` | Clear recorded calls in the namespace. |
| `GET` | `/__admin/models` | List known model IDs in the namespace. |
| `POST` | `/__admin/models` | Register an additional model ID (`{ id }`). |

### Presets

Apply via `runtime.applyPreset(name)` or `POST /__admin/faults { "preset": "<name>" }`:

- `rate_limited` — 429 `rate_limit_exceeded` (with `retry-after: 1`, `count: 1`)
- `authentication_error` — 401 `authentication_error` (`count: 1`)
- `model_not_found` — 404 `model_not_found` (`count: 1`)
- `internal_server_error` — 500 `internal_server_error` (`count: 1`)
- `service_unavailable` — 503 `service_unavailable` (`count: 1`)
- `slow_response` — 50 ms delay (`count: 1`)

### Namespaces

Namespaces are isolated by `x-emulates-namespace` header, `/__admin/ns/<name>/…` path prefix, or Bearer credential mapping (`PUT /__admin/credentials`).

## Deliberately not modelled

- Embeddings, image generation, video generation, and audio endpoints
- Real LLM inference, reasoning traces, or provider-specific routing/fallback logic
- Billing, credit balances, and real OIDC JWT cryptographic verification
- Tool-call execution loops and provider-specific caching telemetry

## API

- `VercelAIGatewayAPI` — In-process Fetch handler (`fetch`, `reset`, `addScript`, `clearScripts`, `clearCalls`, `registerModel`, `scripts`, `calls`, `models`).
- `createRuntime` — Wraps `VercelAIGatewayAPI` with isolated namespaces, clock, faults, presets, and `/__admin/*` routes.
- `VERCEL_AI_GATEWAY_PRESETS` — Built-in gateway fault presets.
- `gatewayError` — Builds a gateway JSON error envelope `Response`.
- `synthesizeFromSchema` — Deterministic JSON Schema value synthesizer used when `responseFormat` requests a JSON schema.
- `DEFAULT_API_KEY` — Default accepted Bearer key (`"fake-gateway-key"`).
- `DEFAULT_MODELS` — Default catalog of known `provider/model` IDs.
- `document`, `operationIds`, `supportedOperationIds` — Generated OpenAPI contract and operation coverage from [openapi.yaml](./openapi.yaml) and [SUPPORT.md](./SUPPORT.md).
- `emulates/vercel-ai-gateway/server` exports `createServer`, `serveTarget`, and `DEFAULT_PORT`.
