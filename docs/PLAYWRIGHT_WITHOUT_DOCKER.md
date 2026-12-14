# Run Playwright signup tests without Docker

A browser, the app server and a Playwright worker usually run in separate processes. A mock installed inside the test worker cannot intercept requests made by the app server. Start the email emulator on a local port so the server and test can share an inbox.

## Start the local email service

Install the fleet CLI and the Resend emulator in the application repository.

```sh
npm install -D @crvouga/mockingbird-fleet @crvouga/mockingbird-service-resend
```

Save this configuration in `mockingbird.json`. Port zero lets the OS choose available ports.

```json
{
  "control": { "port": 0 },
  "services": { "resend": { "port": 0 } }
}
```

```sh
npx mockingbird-fleet serve --config mockingbird.json --dashboard-port 0 --ready-file ready.json
```

## Exercise the signup path

1. Read `services.resend.url` from the ready file. Set `RESEND_BASE_URL` to this URL before starting the server.
2. In Playwright, submit the signup form with a unique synthetic address. Open the ready file’s `dashboard` URL in a second page and select Notifications.
3. Wait for the message addressed to that recipient. Follow its confirmation link and assert the signed-in state in the application.
4. Reset the test environment after the assertion. Give parallel workers their own namespaces or independent fleet processes and ready files.

This covers the application’s email contents and verification logic. Keep actual delivery checks separate. The [notification test guide](https://github.com/crvouga-organization/mockingbird/blob/main/docs/notifications/END_TO_END_TESTS.md) includes ready signals, selectors and code examples.

[Fleet configuration and lifecycle](https://mockingbird.codes/docs/fleets) · [Resend operations](https://mockingbird.codes/services/resend)

## Run the checkout example

The [checkout demo](https://github.com/crvouga-organization/mockingbird/tree/main/scripts/awareness/examples)
uses PostgreSQL, Redis, Stripe and Resend emulators. When two tests share the same stack,
one test’s cleanup deletes the other’s order. Playwright repeats the same steps with a
stack per test and checks that the order and receipt survive.

From the repository root after `bun run setup` and installing Playwright Chromium, run

```sh
bun scripts/awareness/examples/verify.ts
```

[Watch the shared and isolated runs](https://mockingbird.codes/examples/parallel-checkout.webm).
The final timer covers 20 checkouts across two browser sessions, including resets and assertions.
It excludes startup and pauses for reading the report.
