# emulates/vercel

> **Vercel emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [emulates](https://emulates.dev), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://emulates.dev/services/vercel).

projects, deployments, domains, env vars, users, teams, file uploads, protection bypass, blob storage. Runs through emulates’ portable Fetch runtime with SQLite persistence, namespaces, checkpoints, faults and admin controls.

## Install

```sh
npm install emulates
```

## Usage

```ts
import { Vercel } from "@vercel/sdk"
import { HTTPClient } from "@vercel/sdk/lib/http.js"
import { createRuntime } from "emulates/vercel"

// Test setup: the emulator, seeded with one synthetic project.
const emulator = createRuntime({ fixtures: { projects: [{ name: "fixture-app", framework: "nextjs" }] } })

// The app's own Vercel client. Only its HTTP client changes: requests reach the
// emulator in this process instead of api.vercel.com.
const vercel = new Vercel({
  bearerToken: "fixture-token",
  httpClient: new HTTPClient({
    fetcher: (input: RequestInfo | URL, init?: RequestInit) => emulator.fetch(new Request(input, init)),
  }),
})
const domain = await vercel.projects.addProjectDomain({
  idOrName: "fixture-app",
  requestBody: { name: "fixture.example.com" },
})
console.log(domain.verified) // false
const { domains } = await vercel.projects.getProjectDomains({ idOrName: "fixture-app" })
console.log(domains.map((each) => each.name)) // ["fixture.example.com"]
```

`@vercel/sdk` validates every response against Vercel's full schema. With 1.28 the domain,
user, team and deployment-list calls pass; `createProject`, `getProjects`, `filterProjectEnvs`,
`createProjectEnv` and `createDeployment` reach the emulator but fail the SDK's response validation.

## Failed deployment fixtures

```ts
import { createRuntime } from "emulates/vercel"

export function failureTest(sink: (request: Request) => Promise<Response>) {
  const runtime = createRuntime({ deploymentWebhook: { signingSecret: "fixture", sink } })
  const api = runtime.instance()
  api.failNextDeployment({ errorCode: "BUILD_FAILED", errorMessage: "fixture error", errorStep: "build" })
  return {
    runtime,
    // Pass the deployment ID from POST /v13/deployments while it is BUILDING.
    async finishAndReplay(deploymentId: string) {
      const eventId = await api.finishDeployment(deploymentId)
      await api.redeliver(eventId)
    },
  }
}
```

The next successful create consumes the failure. Finishing updates the deployment and build
to ERROR and sends [deployment.error](https://vercel.com/docs/webhooks/webhooks-api#deployment.error)
to the configured in-process sink. Register a team-specific destination with
`POST /v1/webhooks?teamId=…` and `{url,events:["deployment.error"]}`. The URL identifies the
request passed to the sink. The emulator never fetches it. Without registrations the sink
receives one request at a synthetic URL. The [signature](https://vercel.com/docs/webhooks)
is hex HMAC-SHA1 over the JSON body. Redelivery keeps the original bytes and event ID.
Use `runtime.applyPreset("deployment_read_forbidden","default",{count:1})` to inject a 403 on the
next deployment detail GET. Reads use the same teamId as creation.

The registration subset, build transitions and error fixtures are a
**best guess, not oracle-verified**. No build or external delivery takes place.

## Web Analytics & Speed Insights

The emulator serves browser scripts and ingests beacons for `@vercel/analytics` and `@vercel/speed-insights`:

| Method | Path | Purpose |
| --- | --- | --- |
| `GET` | `/_vercel/insights/script.js` | Web Analytics client script (`window.va` / `window.vaq`, `beforeSend`, auto pageview & SPA `pushState`/`popstate`, `track`) |
| `POST` | `/_vercel/insights/view` | Record a page view beacon |
| `POST` | `/_vercel/insights/event` | Record a custom event beacon |
| `GET` | `/_vercel/speed-insights/script.js` | Speed Insights client script (`window.si` / `window.siq`, `beforeSend`, `route`, vitals) |
| `POST` | `/_vercel/speed-insights/vitals` | Record one or more Speed Insights vitals |

Read back or clear recorded beacons per namespace via the admin API (or `api.analyticsEvents()` / `api.speedInsightsVitals()`):

- `GET /__admin/analytics` — filter with `?type=pageview|event`, `?name=`, `?path=`, `?since=`
- `DELETE /__admin/analytics` — clear recorded Web Analytics events
- `GET /__admin/speed-insights` — filter with `?name=` (or `?metric=`), `?page=` (or `?route=`), `?since=`
- `DELETE /__admin/speed-insights` — clear recorded Speed Insights vitals

Beacon payload shapes and script internals are a **best guess, not oracle-verified** (Vercel does not publish a wire specification for these endpoints).

## API

- `VercelAPI`: portable provider instance; accepts SQLite, namespace, clock, fixtures and baseUrl.
- `createRuntime`: shared runtime, including native namespace and checkpoint controls.
- `VERCEL_NAMESPACE`: default storage namespace.
- `document`, `operationIds`, `supportedOperationIds`: registered provider route inventory.
- `createServer`, `DEFAULT_PORT`, `serveTarget` from `/server`: loopback listener and CLI configuration.

`fixtures` accepts synthetic provider seed records. `reset()` restores defaults. Emulate 0.12.1 is a test oracle only, never a runtime dependency. Vendor handlers ported under Apache-2.0 retain their license and attribution; see LICENSE_EMULATE and THIRD_PARTY_NOTICES.md.

See [SUPPORT.md](SUPPORT.md) for coverage and limits and [API_EVIDENCE.md](API_EVIDENCE.md) for validation status.
