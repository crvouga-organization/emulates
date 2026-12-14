# @crvouga/mockingbird-service-langfuse

> **Langfuse emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [Mockingbird](https://mockingbird.codes), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://mockingbird.codes/services/langfuse).

Trace, span and score ingestion with partial batch failures. This WIP follows the [vendor documentation](https://api.reference.langfuse.com/) and synthetic consumer examples.
Script timing, faults and response details are a **best guess, not oracle-verified**.

## Install

`bun add @crvouga/mockingbird-service-langfuse`

## Usage

```ts
import { createServer } from "@crvouga/mockingbird-service-langfuse/server"

const server = await createServer()
try {
  const response = await fetch(server.url + "/api/public/ingestion", {"method": "POST", "headers": {authorization: "Basic " + btoa("fixture:fixture"), "content-type": "application/json"}, "body": "{\"batch\":[{\"id\":\"evt\",\"timestamp\":\"2026-01-01T00:00:00Z\",\"type\":\"trace-create\",\"body\":{\"id\":\"trace\",\"name\":\"fixture\"}}]}"})
  console.log(response.status, (await response.arrayBuffer()).byteLength)
} finally {
  await server.close()
}
```

Use `mockingbird-langfuse serve --port 12232` and set your client's base URL to the listener.
Use synthetic data only. The standard `x-mockingbird-namespace` header selects isolated state.
Use `/__admin/state` for inspection, `/__admin/clock` for time and `/__admin/reset` for a fresh scenario.

## Fixture controls

Use `fixture.projects` with unique `name`, `publicKey` and `secretKey` fields. The default
Basic pair is fixture / fixture. POST /api/public/ingestion accepts trace-create, span-create
and numeric score-create in a batch. Inspect the `accepted` collection by project and traceId.
No raw input or output is retained. Configure `reject` with event IDs, `faults` with per-call
429, 503 or null, and `delayMs` for a cancellable delay before ingestion. The 207 response
and validation rules follow the synthetic consumer contract. No pinned server was run.

## API

The main module exports `createRuntime`, `document`, `operationIds` and `supportedOperationIds`.
The `/server` entry exports `createServer`, `serveTarget` and `DEFAULT_PORT`.

## Deliberately not modelled

No external calls, production authentication, live delivery, billing, inference or webhooks.
