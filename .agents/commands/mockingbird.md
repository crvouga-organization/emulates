---
name: mockingbird
description: Integrate Mockingbird into a TypeScript application for local development, isolated CI workers, end-to-end tests or ephemeral demos. Use when adopting its service emulators or replacing existing test doubles with Mockingbird.
---

# Integrate Mockingbird

Identify the SDKs and actual operations exercised by one application flow. Look up each
[service](https://mockingbird.codes/services) and check supported operations, gaps and
client configuration. Skip scaffolds. Keep unsupported integrations on their existing path
and name any gaps. Each emulator is a separate npm package.

Choose the smallest integration that exercises the real application code.

- **One process** — For HTTP clients that accept a transport, adapt the SDK's fetch to
  `runtime.fetch(new Request(url, init))` using a fresh `createRuntime()` per test.
  Use the [client example](https://mockingbird.codes/docs/getting-started) for the specific SDK.
  For PostgreSQL clients that require a connection string, use the
  [wire server](https://mockingbird.codes/services/postgres) on port zero.
- **Multiple processes** — Start a [fleet](https://mockingbird.codes/docs/fleets) with
  port zero for each server. Wait for its ready file, then inject the assigned URLs into
  the app before starting it. Give each worker a distinct namespace or fleet, including
  its own ready file. Close processes in teardown.
- **Deployed demo** — Bundle only the required emulators as runtime dependencies.
  Use synthetic data. State is local to each instance and can disappear on restart.
  Keep admin controls private and preserve the production client configuration.

Run a happy path and one failure using the app's test runner. Exercise the same identifiers
in parallel to detect state leakage. Check that requests hit the emulator and that the
test cannot fall through to live credentials or vendor URLs. For messaging, assert the
[delivered content](https://mockingbird.codes/docs/notifications/end-to-end-tests).
Report the command, measured result and remaining vendor coverage gaps.
