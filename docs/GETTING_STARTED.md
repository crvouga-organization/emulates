# Getting started

Write a test that creates a Stripe customer and reads it back, with no Stripe account. You need Node 22+ or Bun 1.2+.

<!-- search: quick start first test install vitest stripe sdk in-process createRuntime fetch serve local port mount nextjs nuxt hono bundle admin-ui one emulator fleet emulates.json -->

## Write a test

```sh
npm install -D emulates stripe vitest
```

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

Run it:

```sh
npx vitest run
```

The Stripe SDK builds its usual request. Its HTTP client hands that request to the emulator instead of `api.stripe.com`, and the emulator stores the customer in memory. Each `createRuntime()` starts empty.

## Use another service

Every emulator is in the same `emulates` package, imported by name: `emulates/twilio`, `emulates/s3`. What changes is the SDK setting that points at it. Each page in the [catalog](https://emulates.dev/services) shows that setting in a working example and lists what the emulator does not support.

If your SDK or app cannot take a custom `fetch`, use one of the options below.

## Serve an emulator on a local port

Use this when your app reads a base URL, or runs in another process or language.

```sh
npx emulates-stripe serve --port 8787
```

Point the app at `http://localhost:8787`. Open <http://localhost:8787/__admin/ui> to see its requests and data.

To run several at once, use a [fleet](FLEETS.md).

## Mount an emulator inside your app

Use this for preview deployments, where the app has one origin and nothing else running. In a Next.js route:

```ts
// app/api/mock/google/[...path]/route.ts
import { createRuntime } from "emulates/google"

const google = createRuntime({
  fixtures: { users: [{ email: "ada@example.test", name: "Ada" }] },
})

export const { GET, POST, PUT, PATCH, DELETE, HEAD, OPTIONS } =
  google.mount("/api/mock/google")
```

`mount` also returns a `fetch` handler for other frameworks. In Nuxt with h3 v1, that is `defineEventHandler((event) => mounted.fetch(toWebRequest(event)))`.

Links, redirects, cookies and sign-in pages stay under the mount path. If a proxy changes the public address, pass it as `baseUrl`. Create the runtime outside the request handler, or every request starts empty.

## Bundle an emulator for the browser

The main entry of every emulator runs in browsers and Workers. `./server` entries are for Node.

The admin page adds about 1.3 MB, loaded with a dynamic `import()` the first time someone opens `/__admin/ui`. With code splitting it stays out of your main chunk. In a single-file bundle, leave it out with `--external:./admin-ui.js`.

## Next

- [Start tests from seed data](SEED_DATA.md)
- [Reset, move the clock, and make requests fail](ADMIN_CONTROLS.md)
- [Build a checkout with Postgres and Stripe](POSTGRES_STRIPE_CHECKOUT.md)
- [Use hosted emulators](FREE_INFRA.md) when another machine has to reach them
