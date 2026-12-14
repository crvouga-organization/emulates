# @crvouga/emulates-service-anthropic

> **Anthropic emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [Emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/anthropic).

Messages tool streams and scripted rate limits. This WIP follows the [vendor documentation](https://platform.claude.com/docs/en/build-with-claude/streaming) and synthetic consumer examples.
Script timing, faults and response details are a **best guess, not oracle-verified**.

## Install

`bun add @crvouga/emulates-service-anthropic`

## Usage

```ts
import { createServer } from "@crvouga/emulates-service-anthropic/server"

const server = await createServer()
try {
  const response = await fetch(server.url + "/v1/messages", {"method": "POST", "headers": {"content-type": "application/json", "x-api-key": "fixture", "anthropic-version": "2023-06-01"}, "body": "{\"model\":\"fixture\",\"messages\":[{\"role\":\"user\",\"content\":\"test\"}],\"max_tokens\":256,\"stream\":true,\"tools\":[{\"name\":\"StructuredOutput\",\"input_schema\":{\"type\":\"object\"}}]}"})
  console.log(response.status, (await response.arrayBuffer()).byteLength)
} finally {
  await server.close()
}
```

Use `emulates-anthropic serve --port 12230` and set your client's base URL to the listener.
Use synthetic data only. The standard `x-emulates-namespace` header selects isolated state.
Use `/__admin/state` for inspection, `/__admin/clock` for time and `/__admin/reset` for a fresh scenario.

## Fixture controls

Use `fixture.accounts` with synthetic `key` and `models` arrays. Each model selects a
`model` string, an optional absolute `until` in clock milliseconds, and optional `steps`
indexed by attempt (429 or a tool input object). A cooldown takes precedence over the
current step. The default tool is StructuredOutput. Supply its input schema and
`stream: true` on POST /v1/messages with version 2023-06-01. Inspect `attempts` for counts
by account index and model. Non-streaming completions and general text generation are excluded.

## API

The main module exports `createRuntime`, `document`, `operationIds` and `supportedOperationIds`.
The `/server` entry exports `createServer`, `serveTarget` and `DEFAULT_PORT`.

## Deliberately not modelled

No external calls, production authentication, live delivery, billing, inference or webhooks.
