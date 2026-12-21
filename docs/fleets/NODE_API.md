# Fleet Node API

Start and drive a fleet from TypeScript.

<!-- search: startFleet createInstalledServiceLoader FleetClient withFleetRun NamespacePool renderConnections doctorFleet createFleetIngress profiles scenarios initialize beforeClose limits expiry audit telemetry launchFleet createFleet persistence fleet doctor control render -->

Everything here comes from `emulates/fleet`.

## Start a fleet

```ts
import { createInstalledServiceLoader, startFleet } from "emulates/fleet"

const services = ["stripe", "postgres"]
const fleet = await startFleet(
  {
    services: {
      stripe: { port: 0 },
      postgres: { protocol: "postgres", port: 0, database: "app" },
    },
  },
  { load: createInstalledServiceLoader({ projectRoot: process.cwd(), services }) },
)

fleet.manifest.services.stripe.url
await fleet.close()
```

The first argument is the same document as [`emulates.json`](CONFIGURATION.md). `fleet.manifest` is the ready file.

## Give each test its own namespace

`withFleetRun` creates a namespace, runs your function and deletes the namespace, even if the test fails:

```ts
import { FleetClient, withFleetRun } from "emulates/fleet"

const client = new FleetClient(fleet.manifest.adminBase)

await withFleetRun(client, {}, async (run) => {
  const app = await startApp({ stripeUrl: run.endpoints.stripe })
  run.registerCleanup(() => app.close())
  await checkout(app)
})
```

`baseline` starts it from a snapshot, and `scenario` from one of your [scenarios](#profiles-and-scenarios). Set `preserveOnFailureMs` to keep a failed namespace for a while so you can look at it.

If creating a namespace per test is too slow, `NamespacePool` keeps some ready. Call `acquire()` and `release(lease)`. A released namespace is restored before the next test gets it.

## Call the controller

`FleetClient` has methods for the common [controller routes](CONTROLLER.md), and `request` for the rest:

```ts
const { id } = await client.snapshot("worker-1", { label: "seeded" })
await client.restore("worker-1", id)
await client.reset("worker-1")
await client.request("clock", { namespace: "worker-1", body: { advance: "1h" } })
```

Pass `{ adminKey }` as the second argument if the fleet has one. A failed call throws `FleetClientError` with the status.

## Write a .env file

Map your app's variables to services in `mapping.json`:

```json
{
  "DATABASE_URL": { "service": "postgres" },
  "STRIPE_BASE_URL": { "service": "stripe" }
}
```

```sh
npx emulates serve --config emulates.json --ready-file ready.json --connections-file private.json
npx emulates fleet render --manifest ready.json --connections private.json \
  --mapping mapping.json --output app.env --format dotenv
```

Add `--namespace` for one worker's URLs. From code, use `renderConnections` and `writeConnections`.

## Command line

| Command | What it does |
| --- | --- |
| `emulates fleet doctor --config emulates.json` | Checks the config and the installed packages without starting anything. |
| `emulates fleet control --base <adminBase> --action <route>` | Calls a controller route. `--body` takes a file. The key comes from `EMULATES_ADMIN_KEY`. |
| `emulates fleet render` | Writes connection settings, as above. |
| `emulates fleet rehearse` | Loads an [archive](ARCHIVES.md) into a throwaway fleet. |

## Options for startFleet

| Option | What it does |
| --- | --- |
| `readyFile`, `connectionsFile`, `onReady` | Where to publish the URLs. |
| `initialize` | Seeds data after the ports open and before the fleet reports ready. |
| `workload` | `prepare` and `resume` hooks that stop and restart your app around a reset or restore. `verify` runs in between. |
| `beforeClose` | Runs before shutdown, for example to take a last backup. |
| `profiles`, `scenarios` | Named states. See below. |
| `repository`, `backupPolicy`, `journal`, `archiveProtection` | [Backups](ARCHIVES.md). |
| `limits` | `maxNamespaces`, `maxListeners` and `connections`. There are none by default. |
| `expiry` | Deletes namespaces that nobody has used for `idleMs`. |
| `retention` | How many snapshots to keep, and for how long. |
| `audit`, `telemetry` | Callbacks for who did what, and how long it took. |
| `trace` | Allows request recording. |
| `participants` | Your own state, reset and saved with the fleet. |

Hooks have 30 seconds. Change that with `hookTimeoutMs`, `initializationTimeoutMs` and `shutdownTimeoutMs`.

## Profiles and scenarios

A profile sets clocks, latency and faults on several services under one name:

```ts
await startFleet(config, {
  load,
  profiles: {
    "slow-payments": { stripe: { latency: "2s" } },
  },
})
await client.request("profiles/apply", { namespace: "worker-1", body: { name: "slow-payments" } })
```

`POST /profiles/baseline` removes the faults and latency again.

A scenario also loads fixtures, sets the clock and can seed your own database. Apply it with `POST /scenarios/{name}/apply`. The `ScenarioBundle` type lists its fields.

## Proxy

`createFleetIngress(config, connections)` returns a fetch handler that puts every HTTP service behind one origin. Pass it the contents of the private connections file. It strips admin headers and does not serve the controller. TLS and DNS are up to you. Set the [public address](CONFIGURATION.md#behind-a-proxy) of each service first.

## Without ports

`createFleet` from `emulates/fleet/in-process` runs the emulators behind one fetch handler, with no listeners. It can save its state to any storage with four methods:

```ts
import { createFleet } from "emulates/fleet/in-process"
import { services } from "./services"

const blobs = new Map<string, Uint8Array>()
const fleet = createFleet({
  services,
  persistence: {
    storage: {
      list: () => [...blobs.keys()],
      read: (name) => blobs.get(name),
      write: (name, bytes) => void blobs.set(name, bytes),
      delete: (name) => void blobs.delete(name),
    },
  },
})
await fleet.flush()
```

`npx emulates catalog --services stripe,resend --out services.ts` writes the `services` import. State is saved a second after each change, or at once with `flush()`. Request logs and open connections are not saved. [Cloudflare](CLOUDFLARE.md) uses the same thing with Durable Object storage.
