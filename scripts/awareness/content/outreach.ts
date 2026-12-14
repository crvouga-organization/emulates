import type { Draft } from "./generate.ts"

const site = "https://mockingbird.codes"
const repo = "https://github.com/crvouga-organization/mockingbird"
const services = `${site}/services`
const fleets = `${site}/docs/fleets`
const controls = `${site}/docs/admin-controls`

function draft(kind: Draft["kind"], id: string, channel: string, title: string, body: string): Draft {
  return { kind, id, channel, title, body }
}

export const outreach = [
  draft(
    "post",
    "reddit-typescript",
    "r/typescript",
    "Testing third-party SDKs by replacing the HTTP transport",
    `I built Mockingbird to test TypeScript apps against stateful local APIs. For SDKs that accept a custom fetch, I pass each request to an emulator. The SDK still serializes the request and parses the response. A record created in one call can be read back in the next.

One limitation is that an SDK can call an operation the emulator doesn't implement. Each service page lists coverage and gaps. Which SDK or operation would you check first?

${services}`,
  ),
  draft(
    "post",
    "reddit-node",
    "r/node",
    "Running a Node app against local API, database and cache emulators",
    `I built Mockingbird to run dependencies locally for development and CI. There are two ways to connect a Node app. Inject a fetch handler when you own the client setup, or start a group of emulators on local ports when the app runs in a separate process.

For the second setup I use port 0 and read the assigned URLs from a ready file. That lets parallel runs avoid port collisions. Data isolation is a separate step using per-worker namespaces.

Here’s the configuration. Which part of your local setup would still need a separate service?
${fleets}`,
  ),
  draft(
    "post",
    "reddit-playwright",
    "r/Playwright",
    "How do you test email and SMS verification in parallel?",
    `I built a local inbox for Mockingbird so Playwright can read the message an app sends through an emulated provider. The test can select a message by namespace and recipient, then enter its one-time code back in the app.

This checks the app’s verification flow. Deliverability still needs a real provider. I’d like to hear which assertions you run in CI and which you keep in a separate smoke test.

Interactive inbox: ${site}/tour#notifications`,
  ),
  draft(
    "post",
    "reddit-nextjs",
    "r/nextjs",
    "Keeping a Next.js server and its E2E tests on the same local services",
    `If a test and a Next.js server run in different processes, an in-memory fake inside the test is invisible to the server. I built Mockingbird with a local server mode for this setup.

Start the emulators before Next.js, read their URLs, then inject those URLs into the server’s SDK configuration. The test can reset the same environment between runs.

Would a runnable example for an App Router project help? Here’s how the services start: ${fleets}`,
  ),
  draft(
    "post",
    "reddit-selfhosted",
    "r/selfhosted",
    "Running a disposable development stack without cloud accounts",
    `I built Mockingbird for local development and testing. One process can expose a PostgreSQL emulator, a Redis emulator and local HTTP endpoints. A dashboard shows state and captured notifications.

The default in-memory setup is disposable and API coverage varies. I use it where losing state on restart is acceptable. Which external dependencies make a local development copy of your app difficult to run?

Setup and limitations: ${fleets}`,
  ),
  draft(
    "post",
    "reddit-webdev",
    "r/webdev",
    "Testing the failure paths in signup and checkout",
    `A signup test is easy until you need the email, a delayed webhook or an API error. I built Mockingbird so an app can send requests to local emulators and tests can inspect the resulting messages and inject supported failures.

What failure do you have trouble reproducing in development? I’m looking for real examples to test the controls against.

${controls}`,
  ),
  draft(
    "post",
    "reddit-sideproject",
    "r/SideProject",
    "Would you use an in-memory backend for a public demo?",
    `I’ve been using Mockingbird in my own projects. For a disposable demo, the app can run its database and object storage emulators in the same process. That saves setting up separate services just to let someone try a feature.

The tradeoff is that restarts clear the in-memory data and separate processes have separate state. Would that work for your demo?

${site}`,
  ),
  draft(
    "post",
    "x",
    "X",
    "In-process tests",
    `I built Mockingbird to run API and database emulators inside TypeScript tests. Use a real SDK, reset state between runs and test failures locally. Which dependency slows down your CI? ${services}`,
  ),
  draft(
    "post",
    "bluesky",
    "Bluesky",
    "Local development",
    `I’m looking for TypeScript projects that need a database, a cache and a sandbox account just to run tests. I built Mockingbird to run those dependencies locally. What would you try first? ${fleets}`,
  ),
  draft(
    "post",
    "linkedin",
    "LinkedIn",
    "Parallel CI",
    `Two CI workers create the same customer. One cleans up before the other reads it. Now a passing test fails when the suite runs in parallel.

I built Mockingbird to give each worker isolated service state. The same local configuration runs on a laptop and in CI. You can reset one worker’s data while the others keep running.

I’d like to try this with more TypeScript test suites. Which dependency is hardest to isolate in yours?

${fleets}`,
  ),
  draft(
    "pitch",
    "developer-pilot",
    "Developer pilot",
    "Try Mockingbird on one integration test",
    `I maintain Mockingbird, a set of in-process API and database emulators for TypeScript. Would you be open to trying it on one slow or flaky test? I can work from a public repro with synthetic data and show the setup diff, timing and any unsupported operations.

If it helps, I’d like to check back in two weeks to see whether you kept it. ${services}`,
  ),
  draft(
    "pitch",
    "developer-followup",
    "Opted-in pilot follow-up",
    "Did Mockingbird stay in your test suite?",
    `Did the test make it into your regular local or CI run? If you removed the emulator, what was the first thing that made you switch back? A sentence or a public issue link is enough.`,
  ),
  draft(
    "contribution",
    "oss-maintainer",
    "Open-source maintainer discussion",
    "Optional test setup for one integration",
    `I maintain Mockingbird. Would you welcome a small PR that runs one existing test against a local emulator? I’d keep the live test path, document differences and compare setup and execution time on the same runner. If the emulator misses required behavior, I can report the gap upstream instead.

${repo}`,
  ),
  draft(
    "contribution",
    "starter-kit",
    "Starter kit proposal",
    "Optional local development profile for a TypeScript starter",
    `I maintain Mockingbird. Would you be interested in an opt-in demo profile for contributors without cloud credentials?

I’d add a fleet configuration, read its assigned URLs before starting the app and seed synthetic data. One smoke test would exercise the demo. The normal deployment configuration would stay unchanged.

${fleets}`,
  ),
  draft(
    "pitch",
    "javascript-weekly",
    "JavaScript Weekly",
    "Mockingbird runs stateful API emulators in JavaScript",
    `I maintain Mockingbird, an MIT-licensed collection of TypeScript emulators. The same HTTP emulator can run inside a Node test or a browser playground. Readers can try an operation, inspect supported behavior and copy an SDK example directly from the catalog.

${services}`,
  ),
  draft(
    "pitch",
    "node-weekly",
    "Node Weekly",
    "One Node test environment for HTTP APIs, PostgreSQL and Redis",
    `I built Mockingbird to run local dependencies for Node integration tests. A single configuration starts emulators on isolated ports and exposes a controller for resetting per-worker state. The guide includes startup, connection discovery and namespace configuration.

${fleets}`,
  ),
  draft(
    "pitch",
    "bytes",
    "Bytes",
    "A local inbox for testing verification codes",
    `I maintain Mockingbird. Its notifications demo lets developers inspect the email, SMS and push messages an app sends through local emulators. It’s a concrete way to explore an end-to-end verification flow without sending a real message.

${site}/tour#notifications`,
  ),
  draft(
    "pitch",
    "testing-newsletter",
    "Testing newsletter",
    "A repeatable E2E test for one-time codes",
    `I built Mockingbird to exercise multi-step flows with local API emulators. A Playwright test can request a verification code, read the captured SMS for its own worker and submit the code to the app. The guide includes selectors and a readiness signal.

${repo}/blob/main/docs/notifications/END_TO_END_TESTS.md`,
  ),
  draft(
    "pitch",
    "creator",
    "Developer educator",
    "Demo idea for testing parallel signups",
    `I maintain Mockingbird. A short demo could run two signups with identical fixture data, inspect each worker’s inbox and reset one worker while the other continues. The interesting part is showing where isolation ends and what still needs a live provider check.

Would a small reproducible example be useful? ${fleets}`,
  ),
  ...[
    ["awesome-typescript", "Awesome TypeScript", "TypeScript emulators for third-party APIs and databases in Node, Bun, browsers and Workers."],
    ["awesome-javascript", "Awesome JavaScript", "Stateful local API emulators for JavaScript integration tests and browser demos."],
    ["awesome-nodejs", "Awesome Node.js", "Run local HTTP, PostgreSQL and Redis emulators for Node integration tests."],
    ["awesome-testing", "Awesome Testing", "Isolate parallel tests with resettable API and database emulators."],
    ["awesome-playwright", "Awesome Playwright", "Inspect captured email and SMS messages in Playwright tests using local provider emulators."],
  ].map(([id, channel, description]) =>
    draft("listing", id, channel, "Mockingbird", `- [Mockingbird](${repo}) - ${description}`),
  ),
  draft(
    "listing",
    "alternativeto",
    "AlternativeTo",
    "Mockingbird",
    `Open-source TypeScript emulators for APIs and databases. Run a service in-process or start multiple services on local ports. Reset state, capture notifications and exercise supported failure paths. Check operation coverage before replacing an existing test dependency.

License: MIT
Website: ${site}
Source: ${repo}`,
  ),
  draft(
    "listing",
    "product-hunt",
    "Product Hunt",
    "Mockingbird",
    `In-process API and database emulators for TypeScript

Run E2E tests without cloud accounts, isolate parallel CI workers and deploy disposable demos with storage in memory. Pick the services you need and check their supported operations in the catalog.

${services}`,
  ),
]
