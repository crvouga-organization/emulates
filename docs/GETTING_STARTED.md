# Getting started: your first test against an emulator

Use the official Stripe SDK to create and retrieve a customer in memory. You need Node 22+ or Bun 1.2+ and a package manager.

<!-- search: quick start first test install vitest stripe sdk in-process createRuntime fetch serve one emulator fleet emulates.json -->

The SDK sends requests to the emulator inside your test process. You can run the test offline without Docker or a Stripe account.

## 1. Install

Install emulates, the Stripe SDK, and Vitest.

```bash
npm install -D emulates stripe vitest
```

## 2. Write a test

Save this as `stripe.test.ts`:

```ts
import Stripe from "stripe"
import { expect, test } from "vitest"
import { createRuntime } from "emulates/stripe"

// The Stripe emulator, inside the test process: no server, no network, no Stripe account.
const emulator = createRuntime()

// The official Stripe SDK. Only its HTTP client changes: requests go to the emulator.
const stripe = new Stripe("sk_test_emulates", {
  httpClient: Stripe.createFetchHttpClient((url: string, init: RequestInit) =>
    emulator.fetch(new Request(url, init)),
  ),
})

test("creates a customer and reads it back", async () => {
  const created = await stripe.customers.create({ email: "ada@example.com" })
  const found = await stripe.customers.retrieve(created.id)
  expect(found).toMatchObject({ id: created.id, email: "ada@example.com" })
})
```

The only SDK setting you change is `httpClient`. It routes requests to `emulator.fetch` instead of `api.stripe.com`.

## 3. Run it

```bash
npx vitest run
```

```text
 Test Files  1 passed (1)
      Tests  1 passed (1)
```

The customer was created and read back by the Stripe SDK, against state the emulator holds in
memory. Nothing left the process, and the next `createRuntime()` starts from the same boot state.

## Use another emulator

Find your service in the [catalog](https://emulates.dev/services) for SDK setup, supported operations, and known gaps.
HTTP emulators expose `createRuntime().fetch(request)`. Database emulators use SQL or a wire protocol.

## Next steps

| What your app needs | Where to start |
| --- | --- |
| A single service URL | [Serve an emulator on a local port](#serve-an-emulator-on-a-local-port) |
| Isolated tests, snapshots, or simulated failures | [Control an emulator](#control-an-emulator) |
| A checkout with PostgreSQL and Stripe | [Run both in your test process](#run-in-process-in-a-test) |
| An endpoint on the app’s own origin | [Mount an emulator](#mount-an-emulator-inside-your-app) |
| Several service URLs and a dashboard | [Run a fleet](#run-a-fleet) |
| A public URL, and no process of yours running | [Free infra](FREE_INFRA.md) |
| A fleet managed by your test runner | [Call `startFleet`](FLEETS.md#dashboard) |
| One container for the whole fleet | [Single-container example](../packages/examples/fleet-reference/README.md) |

## Serve an emulator on a local port

When the app talks to one vendor, serve that emulator alone. Every service has a CLI:

```bash
npx emulates-stripe serve --port 8787
```

Set your SDK’s base URL to the printed endpoint. Check readiness at `GET /__admin/health`
or open [the admin UI](http://localhost:8787/__admin/ui) to inspect requests and state.

## Control an emulator

The same controls apply at boot, over `/__admin`, and in request headers. Start with a frozen
clock and a seed, then let each test isolate, shape and rewind its own state:

```bash
npx emulates-stripe serve --port 8787 --seed 7 --clock 2030-01-01T00:00:00Z --freeze
```

```ts
// Each worker gets its own records, clock, faults and ids.
const headers = { "x-emulates-namespace": `worker-${workerId}` }

// Fail the next charge, then prove the retry works.
await fetch("http://localhost:8787/__admin/faults", {
  method: "POST",
  headers: { ...headers, "content-type": "application/json" },
  body: JSON.stringify({ preset: "rate_limited", count: 1 }),
})

// Or shape one request from its own headers.
await fetch("http://localhost:8787/v1/customers", {
  headers: { ...headers, authorization: "Bearer sk_test_emulates", "x-emulates-delay": "2s" },
})

// Between tests: back to exactly the boot state.
await fetch("http://localhost:8787/__admin/reset", { method: "POST", headers })
```

See [Admin controls](ADMIN_CONTROLS.md) for task-based examples and the
[reference](admin-controls/REFERENCE.md) for every route and header.

Use `adminPrefix` or `--admin-prefix` to relocate the control routes. Configure an admin
key when you need one; see [Authoring a service](AUTHORING_A_SERVICE.md) for the shared
control interface and [Fleets](FLEETS.md) for coordinating several emulators.

## Run in-process, in a test

Every HTTP emulator is also a Fetch handler: `createRuntime().fetch(request)` answers the SDK
inside the test process. Use it for unit and integration tests that can inject a `fetch`.

### Install the package

This checkout uses PostgreSQL for products and orders, and Stripe for payments. Install the SDK alongside emulates.

```bash
npm install -D emulates stripe
```

The portable entry runs in Node 22+, Bun 1.2+, browsers, and Workers. Listening servers use
the separate `./server` entry or CLI. Follow the service guide for SDK configuration and
synthetic credentials; local emulation needs no vendor account.

Bundling emulators into a browser app or worker: every emulator depends on the same
`emulates/runtime`, so a bundle of several carries one runtime. The admin page's
client (about 1.3 MB) ships once, as that package's `dist/admin-ui.js`, and loads with a dynamic
`import()` on the first `/__admin/ui` request. With code splitting (`esbuild --splitting`, Vite, Rollup, webpack) it
stays out of your main chunk. In a single-file bundle that never serves the admin page, leave it
out with `--external:./admin-ui.js`; `/__admin/ui` then answers 503.

### Build a checkout

Save these three files in the same directory. The Data → API → Client flow reads a product, confirms a payment, and stores the order. The PostgreSQL engine, Stripe emulator, and application API all run locally.

#### Data · `data.ts`

Seed a product catalog and an orders table in the PostgreSQL emulator.

```ts
import { Database } from "emulates/postgres"

export const db = new Database()

db.exec(`
  CREATE TABLE products (id text PRIMARY KEY, name text, price integer);
  CREATE TABLE orders (id text PRIMARY KEY, product_id text, payment_id text);

  INSERT INTO products VALUES ('starter-kit', 'Developer starter kit', 2900);
`)

// Real SQL, in memory. No database server to configure.
console.log(db.query("SELECT name, price FROM products"))
// [{ name: "Developer starter kit", price: 2900 }]
```

#### API · `api.ts`

Read a product, charge it with the Stripe SDK, and persist the order. The emulator answers the SDK in this process.

```ts
import Stripe from "stripe"
import { createRuntime } from "emulates/stripe"
import { db } from "./data.ts"

// The Stripe SDK your application already uses. Only its HTTP client changes:
// requests reach the emulator in this process instead of api.stripe.com.
const emulator = createRuntime()
export const stripe = new Stripe("sk_test_emulates", {
  httpClient: Stripe.createFetchHttpClient((url: string, init: RequestInit) =>
    emulator.fetch(new Request(url, init)),
  ),
})

export const api = {
  async fetch(request: Request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/orders") {
      return Response.json({ error: "Not found" }, { status: 404 })
    }
    const { productId } = await request.json()
    const [product] = db.query<{ price: number }>(
      "SELECT price FROM products WHERE id = $1", [productId],
    )
    if (!product) return Response.json({ error: "Product not found" }, { status: 404 })

    const intent = await stripe.paymentIntents.create({
      amount: product.price, currency: "usd",
      payment_method: "pm_card_visa", confirm: true,
    })
    if (intent.status !== "succeeded") {
      return Response.json({ paymentStatus: intent.status }, { status: 402 })
    }

    const orderId = crypto.randomUUID()
    db.prepare("INSERT INTO orders VALUES ($1, $2, $3)").run(orderId, productId, intent.id)
    return Response.json({ orderId, paymentStatus: intent.status }, { status: 201 })
  },
}
```

#### Client · `client.ts`

Place an order through the application's Fetch handler. The whole flow stays local.

```ts
import { api } from "./api.ts"

// The same Request / Response interface your client already uses.
export const response = await api.fetch(new Request("http://app.local/orders", {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ productId: "starter-kit" }),
}))

export const order = await response.json()
console.log(response.status)       // 201
console.log(order.paymentStatus)   // "succeeded"

// Product read → payment confirmed → order saved.
// PostgreSQL + Stripe + your API, without a single network request.
```

#### Run the client

```bash
bun client.ts
# Node: npx tsx client.ts
```

The client prints `201` and `succeeded`. The paid order remains in PostgreSQL, and the payment remains in the Stripe emulator. The Stripe SDK builds the same request it sends to `api.stripe.com`; its HTTP client hands that request to the emulator in this process, so the application code calling the SDK does not change. Use fresh emulators or reset their state between independent tests.

When your SDK accepts a Fetch implementation, inject the emulator's handler as documented in the service guide. When the SDK requires a base URL, [run a fleet](#run-a-fleet) or start a single listening server.

## Mount an emulator inside your app

HTTP runtimes expose `mount(prefix)`, which shares the runtime's state and controls while
serving requests beneath your application's origin. It returns `fetch` and the method
handlers needed by [Next.js App Router](https://nextjs.org/docs/app/api-reference/file-conventions/route):

```ts
// app/api/mock/google/[...path]/route.ts
import { createRuntime } from "emulates/google"

const google = createRuntime({
  fixtures: { users: [{ email: "fixture@example.test", name: "Fixture" }] },
})

export const { GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS } =
  google.mount("/api/mock/google")
```

For another Fetch-based framework, forward its Web `Request` to the mounted `fetch` handler.
In Nuxt/Nitro with [h3 v1](https://v1.h3.dev/utils/request), use
`defineEventHandler(event => handler.fetch(toWebRequest(event)))` with
`handler = google.mount("/api/mock/google")`; import `toWebRequest` from `h3`. With
[h3 v2](https://h3.dev/guide/api/h3event), pass `event.req` directly. Only the selected provider
package is required by emulates. Keep the runtime outside the per-request function.

OIDC discovery advertises the incoming origin and mount path; namespace carrier paths remain
usable underneath the mount. Local OAuth forms, redirects, cookies, pagination links and the
admin UI stay under that path. Absolute OAuth callback URLs keep their configured destination.
Non-HTML binary and streaming responses pass through; HTML pages are rewritten. An explicit `baseUrl` overrides the advertised
origin, for example when a reverse proxy provides the public address. Socket Mode still uses
Slack's Node listener.

## Run a fleet

Follow the [fleet quick start](FLEETS.md#quick-start) to start Stripe, Twilio, and Resend.
Use the ports in that example for the commands below. If you choose dynamic ports, read
`services.<name>.url` from `ready.json` and substitute the assigned URLs.

Open [the dashboard](http://127.0.0.1:8790). **Emulators** shows each service’s state and request journal.
**Notifications** shows messages your app sends through the emulators.

Send a text through the Twilio emulator and watch it arrive in the Notifications tab:

```bash
curl http://127.0.0.1:9002/api/2010-04-01/Accounts/AC00000000000000000000000000000000/Messages.json \
  -u AC00000000000000000000000000000000:fixture-token \
  --data-urlencode "To=+12025550123" --data-urlencode "From=+12025550100" \
  --data-urlencode "Body=Your code is 123456"
```

For automated assertions, use the [notifications client](notifications/CLIENT.md) to wait for the message.

### Control the fleet

The controller applies one operation to every emulator. Between tests:

```bash
# Every emulator back to its boot state
curl -X POST http://127.0.0.1:9000/__admin/fleet/namespaces/default/reset

# Save the whole fleet, then put it back
curl -X POST http://127.0.0.1:9000/__admin/fleet/namespaces/default/snapshots
curl -X POST http://127.0.0.1:9000/__admin/fleet/namespaces/default/snapshots/<id>/restore
```

For parallel workers, give each worker its own [namespace](admin-controls/NAMESPACES.md)
with `x-emulates-namespace`. See [fleet controls](FLEETS.md#fleet-controls) for controller routes.

## Load synthetic provider fixtures

The new provider services and expanded GitHub, Slack, Resend and Twilio services accept their
typed `fixtures` shape from a JSON file in the CLI:

```json
{ "users": [{ "email": "fixture@example.test", "name": "Fixture" }] }
```

```bash
emulates-google serve --fixtures google-fixtures.json --port 8901
emulates-google serve --fixtures google-fixtures.json --base-url https://preview.example.test/google
```

Fleet entries accept inline `fixtures` and `baseUrl`; see [Fleets](FLEETS.md). Fixtures replay
after reset. Fixture files contain a provider-specific JSON object, while `--seed` continues to
control deterministic random choices. Use synthetic data. OAuth signing identities for Google,
Apple, Microsoft, Okta and Clerk persist in namespace SQLite state, so restoring a snapshot in
another process keeps its JWKS and tokens usable. Reset retains signing identity while clearing records and issued credentials.
Keep persisted fixture state private when it contains authentication material.


GitHub exposes `prepareFixtures` for tests that need generated App signing keys. Prepare once
and reuse the returned fixtures; the generated keys are returned only to your code, and
explicitly supplied keys are excluded:

```ts
import { createRuntime, prepareFixtures } from "emulates/github"

const prepared = await prepareFixtures({
  apps: [{ app_id: 12345, slug: "fixture-app", name: "Fixture App" }],
})
const github = createRuntime({ fixtures: prepared.fixtures })
// Use prepared.generatedPrivateKeys in your test's JWT signer; keep them private.
```

## Understand coverage and parity

The interactive playground executes the same package in your browser. Supported operations,
verified samples, and parity evidence are separate indicators. Read the package's documented
limits before relying on vendor behavior.

[Testing and parity](TESTING.md) explains reproducibility checks and differential verification
against an oracle. Report missing behavior using the [issue guide](REPORTING_ISSUES.md).

## Try one workflow in your app

Pick one slow or flaky test. Record the existing time, change only its dependencies, then run the
same assertions locally and in CI. Check [parallel PostgreSQL workers](PARALLEL_POSTGRES.md),
[Playwright email verification](PLAYWRIGHT_WITHOUT_DOCKER.md) or [S3 uploads](S3_WITHOUT_AWS.md)
for examples. Coding agents can follow the
[emulates integration skill](https://github.com/crvouga-organization/emulates/blob/main/.agents/commands/emulates.md).

[Share a working setup or ask for migration help](https://github.com/crvouga-organization/emulates/issues/new?template=adoption.md).
Include only public or synthetic examples.
