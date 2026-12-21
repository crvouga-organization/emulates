# Fleets

Run several emulators with one command. Each gets its own port, and one controller resets them together.

<!-- search: fleet emulates.json emulates serve emulates-fleet dashboard ready file connections controller namespace reset snapshot ports local stack docker compose alternative -->

## Quick start

```sh
npm install -D emulates
```

Save this as `emulates.json` next to `package.json`:

```json
{
  "control": { "port": 9000 },
  "services": {
    "stripe": { "port": 9001 },
    "twilio": { "port": 9002 },
    "resend": { "port": 9003 }
  }
}
```

Start it:

```sh
npx emulates serve --config emulates.json --dashboard --ready-file ready.json
# fleet ready: http://127.0.0.1:9000/__admin/fleet
# dashboard:   http://127.0.0.1:8790
```

Point each SDK at its port, for example `RESEND_BASE_URL=http://127.0.0.1:9003`. The [catalog](https://emulates.dev/services) shows the setting for each SDK. Ctrl+C stops everything.

A name under `services` is the name after `emulates/`. If one service fails to start, the whole fleet stops and says which one.

## Dashboard

`--dashboard` serves a page at <http://127.0.0.1:8790> with two tabs:

- **Emulators** shows the data, requests, clock and faults of each emulator.
- **Notifications** shows every email, text, push and chat message your app sent.

Try it by sending a text to the Twilio emulator:

```sh
curl http://127.0.0.1:9002/api/2010-04-01/Accounts/AC00000000000000000000000000000000/Messages.json \
  -u AC00000000000000000000000000000000:fixture-token \
  --data-urlencode "To=+12025550123" --data-urlencode "From=+12025550100" \
  --data-urlencode "Body=Your code is 123456"
```

Use `--dashboard-port` to change the port. Keep the dashboard on your own machine: it has no login and can change every emulator. Tests can read the same messages through the [notifications client](notifications/CLIENT.md).

## Ports

Use `"port": 0` to get a free port, so two fleets can run at once. Read the real URLs from the ready file, which is written once every emulator is up:

```sh
node -p "require('./ready.json').services.stripe.url"
```

If you use fixed ports, wait for `http://127.0.0.1:9000/__admin/health` instead. It answers 503 until the fleet is ready.

## Reset between tests

```sh
curl -X POST http://127.0.0.1:9000/__admin/fleet/namespaces/default/reset
```

To return to a prepared state instead of an empty one, take a snapshot and restore it:

```sh
curl -X POST http://127.0.0.1:9000/__admin/fleet/namespaces/default/snapshots
curl -X POST http://127.0.0.1:9000/__admin/fleet/namespaces/default/snapshots/<id>/restore
```

The `<id>` is in the first response. Close database pools and finish open requests first, or the controller answers 409. It has [more operations](fleets/CONTROLLER.md), including the clock.

## Parallel workers

One fleet can serve every test worker. Send `x-emulates-namespace: worker-1` with each request, and that worker gets its own data, clock and faults. If your SDK cannot add a header, use `<service url>/__admin/ns/worker-1` as its base URL.

Reset one worker with `/namespaces/worker-1/reset`.

## Postgres and Redis

These speak their own protocols, so a namespace cannot be a header. List the namespaces, and each gets its own port:

```json
{
  "services": {
    "postgres": {
      "protocol": "postgres",
      "port": 5433,
      "database": "app",
      "namespaces": { "worker-1": "app", "worker-2": "app" }
    },
    "redis": {
      "protocol": "redis",
      "port": 6380,
      "namespaces": { "worker-1": 0, "worker-2": 0 }
    }
  }
}
```

The URLs are in the ready file at `services.postgres.namespaces.endpoints["worker-1"]`.

## Start it from code

```ts
import { createInstalledServiceLoader, startFleet } from "emulates/fleet"

const services = ["stripe", "twilio"]
const fleet = await startFleet(
  { services: { stripe: { port: 0 }, twilio: { port: 0 } } },
  { load: createInstalledServiceLoader({ projectRoot: process.cwd(), services }) },
)
console.log(fleet.manifest.services.stripe.url)
await fleet.close()
```

This fits a test runner's global setup. The [Node API](fleets/NODE_API.md) has hooks, isolated runs and a client.

## More

- [Configuration](fleets/CONFIGURATION.md): every key in `emulates.json`
- [Controller](fleets/CONTROLLER.md): the HTTP routes that act on the whole fleet
- [Archives and backups](fleets/ARCHIVES.md): move a fleet's state to another process
- [Node API](fleets/NODE_API.md): start and drive a fleet from TypeScript
- [Run on Cloudflare](fleets/CLOUDFLARE.md): host emulators in Durable Objects
- [One container](../packages/examples/fleet-reference/README.md): an image with the whole fleet in it
