# Run a fleet on Cloudflare

Host emulators in Durable Objects on your own account.

<!-- search: host hosted deploy cloudflare worker durable object sqlite persistence serverless wrangler websocket createDurableFleet routeToFleet restrictFetch catalog self-host -->

If you only need a shared URL for tests, the [free fleet](../FREE_INFRA.md) already does this.

An emulator loads when it is first used. Its state is saved in the object's SQLite database, so it survives deploys. An object that nobody uses for seven days deletes itself.

## Set up

```sh
npm install emulates
npx emulates catalog --services stripe,resend --out src/services.ts
```

The second command writes a module that loads the emulators you name. Save this as `src/worker.ts`:

```ts
import { DurableObject } from "cloudflare:workers"
import { createDurableFleet, routeToFleet } from "emulates/fleet/cloudflare"
import { services } from "./services"

export class Emulators extends DurableObject<Env> {
  fleet = createDurableFleet(this.ctx, { services })
  fetch(request: Request) { return this.fleet.fetch(request) }
  alarm() { return this.fleet.alarm() }
}

export default {
  async fetch(request: Request, env: Env) {
    const route = await routeToFleet(request, { services: Object.keys(services) })
    return route instanceof Response
      ? route
      : env.EMULATORS.getByName(route.id).fetch(route.request)
  },
}
```

Wrangler would join all the emulators into one large module. Bundle with esbuild instead, so each one stays separate:

```sh
npx esbuild src/worker.ts --bundle --splitting --format=esm --minify --outdir=dist \
  --conditions=workerd,worker,browser --external:cloudflare:workers
```

```jsonc
// wrangler.jsonc
{
  "name": "emulators",
  "main": "dist/worker.js",
  "base_dir": "dist",
  "compatibility_date": "2026-03-01",
  "no_bundle": true,
  "find_additional_modules": true,
  "rules": [{ "type": "ESModule", "globs": ["**/*.js"] }],
  "durable_objects": { "bindings": [{ "name": "EMULATORS", "class_name": "Emulators" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Emulators"] }]
}
```

Then run `npx wrangler deploy`.

## Send a request

```sh
curl https://emulators.example.com/v1/customers -u sk_test_x: \
  -H 'x-emulates-service: stripe' -H 'x-emulates-key: 9f2c41d7a0b84e6f'
```

| Header | Value |
| --- | --- |
| `x-emulates-service` | Which emulator. |
| `x-emulates-key` | Whose state. Make up 16 to 128 letters, digits, `_`, `.` or `-`, and keep it secret. |
| `x-emulates-origin` | The address to print in links, if you use a local proxy. Optional. |

`routeToFleet` takes `headers` to rename these, and `keyPattern` to change what a key looks like.

## Postgres and Redis

Clients connect over a WebSocket to the same Worker, with the same headers. Each binary message carries bytes of the wire protocol, so you need a small TCP-to-WebSocket bridge next to the client.

Without a bridge, send SQL to `POST /__admin/sql/query`, and Redis commands to `POST /` as JSON, such as `["SET", "key", "value"]`.

## One object or many

By default each emulator gets its own object, with 128 MB of memory. Set `objectPer: "key"` to put all of a key's emulators in one object. Then the [controller routes](CONTROLLER.md) can reset or snapshot them together: send those without `x-emulates-service`.

## Options

| `createDurableFleet` option | Default | Meaning |
| --- | --- | --- |
| `idleMs` | 7 days | Delete the state after this long without use. `0` keeps it. |
| `answerMs` | 60 s | Longest wait for an answer before a 504. |
| `maxConnections` | 64 | Open WebSockets. |
| `connectionIdleMs` | 30 min | Close a silent WebSocket after this. |
| `persistence.delayMs` | 1000 | Save this long after a change. |
| `persistence.maxBytes` | none | Largest saved state of one emulator. Past it, requests get a 507. |
| `persistence.onRestoreError` | `"fail"` | If saved state cannot be read, answer 503 and keep it. `"empty"` starts over. |
| `fetch` | `globalThis.fetch` | How webhooks are sent. |

## If strangers can reach it

Emulators send webhooks to any address they are given. Limit that to public https hosts:

```ts
import { restrictFetch } from "emulates/fleet/in-process"

globalThis.fetch = restrictFetch(globalThis.fetch, { perMinute: 60 })
```

Set `persistence.maxBytes` too, and put a rate limit in front of the Worker.

## Limits

- A crash can lose the last second of changes.
- Each save rewrites the emulator's whole state, so this suits test data, not gigabytes.
- A webhook retry waits while the object is asleep, until its next request.
