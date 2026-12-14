# Deploy a full-stack demo without provisioning separate data services

A demo that resets between visits can keep its database, cache and object store inside the app. The deployment still needs a place to run the code. It can skip separate database, cache and storage accounts.

## Decide who owns the data

For a single-user browser demo, initialize the emulators in the browser and seed synthetic records when the session starts. For a server demo, scope state to each visitor. A shared process can otherwise expose one visitor’s changes to the next.

## Keep the demo reproducible

1. Choose the operations you need from the [service catalog](https://mockingbird.codes/services). Check support before swapping in a new client.
2. Put the emulator packages in the demo’s runtime dependencies. Initialize them once per intended session and inject them into the application’s data access layer.
3. Seed the same small dataset each time. Add a reset action that recreates only that session’s data.
4. Test with two sessions. Change a record in one, verify the other is unchanged, then restart and confirm the demo returns to its initial state.

In-memory data can disappear on reload, restart or process eviction. Distinct app instances do not share it. Use persistent infrastructure when the app must retain user data or coordinate writes across instances.

[PostgreSQL API and limitations](https://github.com/crvouga-organization/mockingbird/blob/main/packages/service/postgres/README.md) · [Redis](https://mockingbird.codes/services/redis) · [S3](https://mockingbird.codes/services/s3)

## Bundle the example

The [checkout starter](https://github.com/crvouga-organization/mockingbird/tree/main/scripts/awareness/examples)
includes the UI, PostgreSQL, Redis, payment API and receipt inbox in one Bun bundle.
It uses a shared synthetic order per process. Anyone viewing the same instance can reset it.

From a built checkout, run

```sh
bun build scripts/awareness/examples/demo.ts --target bun --outfile checkout.mjs
bun checkout.mjs
```

Open `http://127.0.0.1:3000`. Deploy the same file to a Bun host and pass the port and bind
address as arguments. No separate database or cache server is required.
