---
name: emulates
description: Integrate emulates into a TypeScript application for local development, isolated CI workers, end-to-end tests, ephemeral demos, or the free hosted fleet. Use when adopting its service emulators or replacing existing test doubles with emulates.
---

# Integrate emulates

Identify the SDKs and actual operations exercised by one application flow. Look up each
[service](https://emulates.dev/services) and check supported operations, gaps and
client configuration. Skip scaffolds. Keep unsupported integrations on their existing path
and name any gaps. Install `emulates` once and import each emulator from `emulates/<service>`.

Choose the smallest integration that exercises the real application code.

- **One process** — For HTTP clients that accept a transport, adapt the SDK's fetch to
  `runtime.fetch(new Request(url, init))` using a fresh `createRuntime()` per test.
  Use the [client example](https://emulates.dev/docs/getting-started) for the specific SDK.
  For PostgreSQL clients that require a connection string, use the
  [wire server](https://emulates.dev/services/postgres) on port zero.
- **Multiple processes** — Start a [fleet](https://emulates.dev/docs/fleets) with
  port zero for each server. Wait for its ready file, then inject the assigned URLs into
  the app before starting it. Give each worker a distinct namespace or fleet, including
  its own ready file. Close processes in teardown.
- **Deployed demo** — Bundle only the required emulators as runtime dependencies.
  Use synthetic data. State is local to each instance and can disappear on restart.
  Keep admin controls private and preserve the production client configuration.
- **Public URL** — When another machine must reach the services and no local process
  can stay up, follow the agent contract in
  [docs/FREE_INFRA.md](https://raw.githubusercontent.com/crvouga-organization/emulates/main/docs/FREE_INFRA.md)
  (also inlined in `llms.txt`). `POST https://fleet.emulates.dev/v1/fleets` with an
  empty body, then point each SDK at the returned URL. Synthetic data only. This is
  not a production database, and it does not send email, SMS, or webhooks.

Run a happy path and one failure using the app's test runner. Exercise the same identifiers
in parallel to detect state leakage. Check that requests hit the emulator and that the
test cannot fall through to live credentials or vendor URLs. For messaging, assert the
[delivered content](https://emulates.dev/docs/notifications/end-to-end-tests).
Report the command, measured result and remaining vendor coverage gaps.
