# @crvouga/mockingbird-service-fal

> **fal.ai emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [Mockingbird](https://mockingbird.codes), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://mockingbird.codes/services/fal).

Queued image and video requests, status and synthetic assets. This WIP follows the [vendor documentation](https://docs.fal.ai/model-apis/model-endpoints/queue) and synthetic consumer examples.
Script timing, faults and response details are a **best guess, not oracle-verified**.

## Install

`bun add @crvouga/mockingbird-service-fal`

## Usage

```ts
import { createServer } from "@crvouga/mockingbird-service-fal/server"

const server = await createServer()
try {
  const response = await fetch(server.url + "/fal-ai/nano-banana-pro", {"method": "POST", "headers": {"content-type": "application/json", "Authorization": "Key fixture"}, "body": "{\"prompt\":\"fixture\",\"num_images\":1}"})
  console.log(response.status, (await response.arrayBuffer()).byteLength)
} finally {
  await server.close()
}
```

Use `mockingbird-fal serve --port 12234` and set your client's base URL to the listener.
Use synthetic data only. The standard `x-mockingbird-namespace` header selects isolated state.
Use `/__admin/state` for inspection, `/__admin/clock` for time and `/__admin/reset` for a fresh scenario.

## Fixture controls

Set `fixture.keys` to synthetic Key credentials. The default is fixture. Configure
`startMs` and `readyMs` relative to submission, `dropFirst` for lost acknowledgement,
and `faults` with submit, poll, result and asset arrays of 429, 503 or null. Each retry
enqueues independently. Inspect the jobs collection by owner index. Route both queue.fal.run
and assets.invalid through the same runtime. The fixtures return a 1×1 PNG or a 16×16 MP4
test pattern. Model parameters do not change the media.

## API

The main module exports `createRuntime`, `document`, `operationIds` and `supportedOperationIds`.
The `/server` entry exports `createServer`, `serveTarget` and `DEFAULT_PORT`.

## Deliberately not modelled

No external calls, production authentication, live delivery, billing, inference or webhooks.
