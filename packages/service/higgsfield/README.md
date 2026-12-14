# @crvouga/mockingbird-service-higgsfield

> **Higgsfield emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [Mockingbird](https://mockingbird.codes), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://mockingbird.codes/services/higgsfield).

Soul v2 idempotent submissions, terminal states and assets. This WIP follows the [vendor documentation](https://docs.higgsfield.ai/docs/concepts/requests) and synthetic consumer examples.
Script timing, faults and response details are a **best guess, not oracle-verified**.

## Install

`bun add @crvouga/mockingbird-service-higgsfield`

## Usage

```ts
import { createServer } from "@crvouga/mockingbird-service-higgsfield/server"

const server = await createServer()
try {
  const response = await fetch(server.url + "/higgsfield-ai/soul/v2/standard", {"method": "POST", "headers": {"content-type": "application/json", "Authorization": "Key fixture"}, "body": "{\"prompt\":\"fixture\",\"batch_size\":1}"})
  console.log(response.status, (await response.arrayBuffer()).byteLength)
} finally {
  await server.close()
}
```

Use `mockingbird-higgsfield serve --port 12235` and set your client's base URL to the listener.
Use synthetic data only. The standard `x-mockingbird-namespace` header selects isolated state.
Use `/__admin/state` for inspection, `/__admin/clock` for time and `/__admin/reset` for a fresh scenario.

## Fixture controls

Set `fixture.keys` to synthetic Key credentials. The default is fixture. Supply an
Idempotency-Key on Soul v2 standard submissions. Retries within an identity recover the same
job after `dropFirst`. Inspect the jobs collection by owner index. Configure `readyMs`,
`states` (completed, failed, nsfw or canceled in acceptance order) and `faults` with
submit, poll and asset arrays of HTTP statuses or null. Route both api.higgsfield.ai and
assets.invalid through the same runtime. Completed jobs supply a 1×1 PNG.

## API

The main module exports `createRuntime`, `document`, `operationIds` and `supportedOperationIds`.
The `/server` entry exports `createServer`, `serveTarget` and `DEFAULT_PORT`.

## Deliberately not modelled

No external calls, production authentication, live delivery, billing, inference or webhooks.
