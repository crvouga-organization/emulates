# Write your own emulator

Emulate an HTTP API that is not in the catalog, such as one of your own services.

<!-- search: custom emulator own service authoring defineHttpService Collection IdSequence serveTarget createRuntime internal api private fleet target imports -->

You write the routes. The runtime adds what the other emulators have: reset, snapshots, a clock, faults, a request log and namespaces.

If the API is public, you can also [ask for it](REPORTING_ISSUES.md) to be added to the catalog.

## Example

A job queue with two routes. Save it as `src/jobs.ts`:

```ts
import { Collection, defineHttpService, IdSequence } from "emulates/runtime/authoring"

export const { createRuntime, serveTarget } = defineHttpService({
  name: "jobs",
  version: "1.0.0",
  document: {
    openapi: "3.1.0",
    info: { title: "Example job queue", version: "1" },
    paths: {
      "/jobs": {
        post: { operationId: "enqueue", responses: { "201": { description: "Queued" } } },
        get: { operationId: "count", responses: { "200": { description: "Queue size" } } },
      },
    },
  },
  state: [{ name: "jobs" }],
  handlers({ sqlite, namespace, clock }) {
    const jobs = new Collection<{ queuedAt: number }>(sqlite, namespace, "jobs")
    const ids = new IdSequence(sqlite, namespace)
    return {
      enqueue() {
        const id = ids.next("job")
        jobs.insert(id, { queuedAt: clock.now() })
        return Response.json({ id }, { status: 201 })
      },
      count: () => Response.json({ count: jobs.count() }),
    }
  },
})
```

Call it from a test:

```ts
import { expect, test } from "vitest"
import { createRuntime } from "./jobs"

test("queues a job", async () => {
  const jobs = createRuntime()
  await jobs.fetch(new Request("http://jobs.test/jobs", { method: "POST" }))
  const res = await jobs.fetch(new Request("http://jobs.test/jobs"))
  expect(await res.json()).toEqual({ count: 1 })
})
```

## Rules

- `document` is an OpenAPI document. There must be a handler for each `operationId`, and no others.
- Keep data in `Collection`, and take ids from `IdSequence`. Reset and snapshots only know about data stored there.
- Take the time from `clock` and random numbers from `rng`, so that tests can control them.
- `bodyIssues(context)` checks a request body against the document. Use it to return the errors the real API returns.
- `before`, `notFound`, `unsupported` and `onError` replace the default responses.

## Run it in a fleet

Compile it, then tell Node where it is in your app's `package.json`:

```json
{ "type": "module", "imports": { "#emulates/jobs/server": "./dist/jobs.js" } }
```

Name it in `emulates.json`:

```json
{ "services": { "queue": { "target": "jobs", "port": 0 }, "stripe": { "port": 0 } } }
```

The module must export `serveTarget`, and its name must match the `target`. Check the setup with `npx emulates fleet doctor --config emulates.json`.
