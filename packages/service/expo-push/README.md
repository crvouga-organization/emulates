# @crvouga/mockingbird-service-expo-push

> **Expo Push emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [Mockingbird](https://mockingbird.codes), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://mockingbird.codes/services/expo-push).

Ordered push tickets and delayed device receipts. This WIP follows the [vendor documentation](https://docs.expo.dev/push-notifications/sending-notifications/) and synthetic consumer examples.
Script timing, faults and response details are a **best guess, not oracle-verified**.

## Install

`bun add @crvouga/mockingbird-service-expo-push`

## Usage

```ts
import { createServer } from "@crvouga/mockingbird-service-expo-push/server"

const server = await createServer()
try {
  const response = await fetch(server.url + "/--/api/v2/push/send", {"method": "POST", "headers": {"content-type": "application/json"}, "body": "[{\"to\":\"ExpoPushToken[fixture]\"}]"})
  console.log(response.status, (await response.arrayBuffer()).byteLength)
} finally {
  await server.close()
}
```

Use `mockingbird-expo-push serve --port 12231` and set your client's base URL to the listener.
Use synthetic data only. The standard `x-mockingbird-namespace` header selects isolated state.
Use `/__admin/state` for inspection, `/__admin/clock` for time and `/__admin/reset` for a fresh scenario.

## Fixture controls

Set `fixture.token` for Bearer security. Set `devices` to records with `to` and optional
`ticket`, `receipt` error names and `delayMs`. An immediate error creates no outbox record.
Send arrays of up to 100 messages. GetReceipts omits pending IDs and returns ready records
in reverse request order. The `sendFaults` and `receiptFaults` arrays accept 429, 503 or null
per request. Snapshots preserve the outbox, deadlines and fault positions.

## API

The main module exports `createRuntime`, `document`, `operationIds` and `supportedOperationIds`.
The `/server` entry exports `createServer`, `serveTarget` and `DEFAULT_PORT`.

## Deliberately not modelled

No external calls, production authentication, live delivery, billing, inference or webhooks.
