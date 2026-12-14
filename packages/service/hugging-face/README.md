# @crvouga/mockingbird-service-hugging-face

> **Hugging Face Hub emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [Mockingbird](https://mockingbird.codes), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://mockingbird.codes/services/hugging-face).

Revision-pinned public file downloads and transfer faults. This WIP follows the [vendor documentation](https://huggingface.co/docs/huggingface_hub/package_reference/file_download) and synthetic consumer examples.
Script timing, faults and response details are a **best guess, not oracle-verified**.

## Install

`bun add @crvouga/mockingbird-service-hugging-face`

## Usage

```ts
import { createServer } from "@crvouga/mockingbird-service-hugging-face/server"

const server = await createServer()
try {
  const response = await fetch(server.url + "/fixture/whisper/resolve/main/model.bin")
  console.log(response.status, (await response.arrayBuffer()).byteLength)
} finally {
  await server.close()
}
```

Use `mockingbird-hugging-face serve --port 12233` and set your client's base URL to the listener.
Use synthetic data only. The standard `x-mockingbird-namespace` header selects isolated state.
Use `/__admin/state` for inspection, `/__admin/clock` for time and `/__admin/reset` for a fresh scenario.

## Fixture controls

Seed `fixture.files` with repo, revision, path and a byte array named bytes. Optional
fields include sha256, delayMs, redirect and attempts. A local redirect keeps the same path.
Attempts select complete, truncate, corrupt, chunked or unavailable in order. The downloads
collection counts attempts by repo/revision/path. To move main, insert a revision string
under repo/main in the aliases collection. Only public synthetic files are supported.
The default fixture/whisper v1 model.bin contains the three ASCII bytes abc.

## API

The main module exports `createRuntime`, `document`, `operationIds` and `supportedOperationIds`.
The `/server` entry exports `createServer`, `serveTarget` and `DEFAULT_PORT`.

## Deliberately not modelled

No external calls, production authentication, live delivery, billing, inference or webhooks.
