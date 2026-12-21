# Start tests from seed data

Create the records your tests need once, then put them back before each test.

<!-- search: seed data fixtures snapshot restore reset test data baseline prepareFixtures -->

```ts
import Stripe from "stripe"
import { createRuntime } from "emulates/stripe"
import { beforeEach, expect, test } from "vitest"

const emulator = createRuntime()
const stripe = new Stripe("sk_test_emulates", {
  httpClient: Stripe.createFetchHttpClient((url: string, init: RequestInit) =>
    emulator.fetch(new Request(url, init)),
  ),
})

// Create the records with the SDK, then save them.
await stripe.products.create({ id: "starter-kit", name: "Starter kit" })
await stripe.prices.create({ product: "starter-kit", currency: "usd", unit_amount: 2900 })
emulator.snapshots.create({ name: "seeded" })

beforeEach(() => emulator.snapshots.restore("seeded"))

test("a test can change the data", async () => {
  await stripe.products.update("starter-kit", { name: "Renamed" })
  expect((await stripe.products.retrieve("starter-kit")).name).toBe("Renamed")
})

test("the next test gets the seeded data back", async () => {
  expect((await stripe.products.retrieve("starter-kit")).name).toBe("Starter kit")
  expect((await stripe.prices.list()).data).toHaveLength(1)
})
```

`restore` also puts back the clock and the id sequence, so tests behave the same in any order. If a test needs no data, `emulator.reset()` returns the emulator to empty.

To keep the seed in a file, or to load it into a served emulator, [export the snapshot](admin-controls/SNAPSHOT_AND_RESTORE.md).

## Fixtures

Some records cannot be created through the vendor's API, such as the Google accounts a user can pick on the sign-in page. Emulators that need them take `fixtures`:

```ts
import { createRuntime } from "emulates/google"

const google = createRuntime({
  fixtures: { users: [{ email: "ada@example.test", name: "Ada" }] },
})
```

The same object works as a file for the command line, and inline in [`emulates.json`](fleets/CONFIGURATION.md#fixtures):

```sh
npx emulates-google serve --port 8901 --fixtures google.json
```

Fixtures come back after every reset. The emulator's README lists the fields it accepts.

GitHub Apps need a private key. `prepareFixtures` generates one, so you do not have to commit it:

```ts
import { createRuntime, prepareFixtures } from "emulates/github"

const { fixtures, generatedPrivateKeys } = await prepareFixtures({
  apps: [{ app_id: 12345, slug: "fixture-app", name: "Fixture App" }],
})
const github = createRuntime({ fixtures })
// Sign your app's JWTs with generatedPrivateKeys.
```
