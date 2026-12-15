# Why emulates: local emulators of third-party APIs

Test stateful API and database workflows locally with the client your application already uses.

## Local execution

Pass the emulator’s `fetch` handler to your SDK to run a [test in memory](GETTING_STARTED.md).
If your application expects service URLs, [start a fleet](FLEETS.md) and point each client at its local port.
Use [admin controls](ADMIN_CONTROLS.md) to reproduce payment declines, rate limits, and repeated webhook deliveries.

## Stateful emulation

- **Stateful.** A customer you create is there when you list customers. Orders move through their
  states, subscriptions renew when you move the clock, and webhooks are signed and delivered.
- **Contract-driven.** Every HTTP emulator is built against a vendored OpenAPI contract, and each
  package lists the operations it does not emulate yet, with a reason for each gap.
- **Controllable.** The same admin surface everywhere: reset, snapshot and restore, a controllable
  clock, named fault presets, a request journal, and isolation by namespace so parallel workers
  share one process safely.
- **Isomorphic.** Every emulator is the same package in Node, Bun, browsers, and Workers. The
  playgrounds on the docs site run that package in your browser tab.

## Verification against contracts and oracles

emulates verifies the supported behavior with
property-based tests driven by each contract (details in [TESTING.md](TESTING.md)):

1. **Self-parity, in CI.** Random stateful walks generated from the OpenAPI spec run against two
   independent instances. They must agree after every step, and every response must conform to
   the spec.
2. **Live parity, with credentials.** The same walks run against the vendor's real sandbox and a
   fresh emulator. Responses are canonicalized (ids, timestamps, tokens) and diffed, and failures
   shrink to a minimal reproduction.
3. **Consumer acceptance.** Each package drives a port of the consuming app's own client and
   webhook code, and where the app uses the vendor SDK, the SDK is pointed at the emulator.

## Parity

Every service declares its own parity in `package.json` as `emulates.parity`: a short
statement of the vendor surface it keeps in step. The docs site, `llms.txt` and `catalog.json`
show that statement, generated from that one field. The current list is the
[services catalog](https://emulates.dev/services).

## Docs that cannot drift

The [catalog](https://emulates.dev/services) takes service names and parity statements from package metadata
and operation coverage from the built contracts. The docs build runs the quick start, playground samples,
and SQL snippets against the packages. See the [design guide](DESIGN.md) for how to update shared copy.

## For coding agents

Start with [`llms.txt`](../llms.txt) for service links and parity statements. The docs site also serves
individual guides at `/services/<name>.md`, all service guides at `/llms-full.txt`, and metadata at `/catalog.json`.

## When not to use it

- For a final check against the real vendor before a release. Run a small live suite for that.
  emulates’ own live parity exists for the same reason.
- For vendor behavior an emulator does not model yet. Each package's README and `SUPPORT.md` say what
  is deliberately not modelled.
