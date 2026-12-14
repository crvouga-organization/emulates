# Local checkout starter

One Bun app runs four emulators. A checkout creates and confirms a payment through Stripe's
REST interface, inserts a Postgres order, decrements Redis stock and sends a receipt to the
Resend outbox. Reload the page to read the state back from each emulator. No real payments or
email deliveries occur.

From the repository root, run `bun run setup` once to install dependencies and build the
workspace. If the workspace is already built, skip setup.

## Local development

```sh
bun scripts/awareness/examples/demo.ts
```

Open <http://127.0.0.1:3000>, place an order, then reset. Each server instance owns a fresh
stack. The demo accepts one order per reset. The sample credentials only go to in-process
emulators. No vendor account or Docker daemon is required.

## CI and recording

```sh
bun scripts/awareness/examples/verify.ts
bun scripts/awareness/examples/verify.ts --record .awareness/checkout.webm
```

Use the first command as a CI step. It starts two independent app instances on free loopback
ports, checks the order, payment, stock and receipt in Chromium, verifies that resetting one
instance preserves the other, and repeats checkout in parallel. Playwright uses the Storybook
browser launcher, which installs Chromium if missing. The browser test fails on external
requests. The second command adds captions and timed pauses to produce a one-minute WebM.
The video duration includes these pauses and is unrelated to test performance.

## Standalone side project

```sh
bun build scripts/awareness/examples/demo.ts --target bun --outfile .awareness/checkout.mjs
bun .awareness/checkout.mjs
```

The bundle includes the UI and all four services. Copy just `checkout.mjs` to a Bun host.
On a host that supplies a port and routes HTTP to the container, use this start command.

```sh
bun checkout.mjs "${PORT:-3000}" 0.0.0.0
```

This is a disposable demo. Visitors to one instance share state and can reset it. Data
disappears on restart and each replica has its own copy. Use synthetic data only.
