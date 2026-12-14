# Hosted fleets

Open [Create a fleet](https://mockingbird.codes/fleet/) or use the following Node 22+ script.
Use synthetic fixtures and fake vendor credentials only. Anyone with a base URL can read or
modify the fleet's emulated data across namespaces and services. Keep the URLs and admin token
in memory, out of source control, command lines, shared request logs, browser history and CI
output. The token cannot be recovered. The service has no signup, backups for users or SLA.

```js
const api = "https://fleet.mockingbird.codes/v1/fleets"
const created = await fetch(api, { method: "POST" })
if (!created.ok) throw Error("Fleet creation failed")
const { id, urls, adminToken } = await created.json()
const headers = { "x-mockingbird-namespace": "worker-1" }
const admin = { ...headers, authorization: "Bearer " + adminToken }
try {
  const result = await fetch(urls.stripe + "/v1/customers", {
    method: "POST",
    headers: { ...headers, authorization: "Bearer sk_test_mockingbird" },
    body: new URLSearchParams({ email: "test@example.com" }),
  })
  if (!result.ok) throw Error("Customer creation failed")
  const reset = await fetch(api + "/" + id + "/reset", { method: "POST", headers: admin })
  if (!reset.ok) throw Error("Reset failed")
} finally {
  const deleted = await fetch(api + "/" + id, { method: "DELETE", headers: admin })
  if (!deleted.ok) throw Error("Delete failed")
}
```

Each returned URL ends in `/f/<id>/<service>`. Append the vendor path including its leading
slash. A relative URL constructor with an absolute path drops the prefix. For SDKs requiring
the path at the domain root, send both `x-mockingbird-fleet: <id>` and
`x-mockingbird-service: <service>` to the same host. This also keeps the capability out of
vendor request URLs. The admin token belongs only in the control Authorization header. See
[the SDK smoke](test/smoke.ts) for a real Stripe client.

The namespace defaults to `default` and accepts 1–64 ASCII letters, digits, dots, underscores
or hyphens. A reset deletes that namespace across all services. GET the same admin URL with
`/status` in place of `/reset` to inspect warm services, snapshot writes and persisted bytes.
DELETE removes the entire fleet. The internal admin tree, including its namespace URL aliases,
is unavailable. Namespace separation is for concurrent tests. Create separate fleets for
independent trust boundaries.

## Scope and limits

The public allowlist is Airtable, Expo Push, Resend, Slack, Stripe v1 and Turnstile. These are
the repository's HTTP emulators with their existing operation coverage. When the
[PostgreSQL gateway](../../infra/postgres/README.md) is enabled, fleet creation also
returns a private `databaseUrl` for the default namespace. Its dedicated WebSocket
route carries PostgreSQL traffic to the same Fleet object. HTTP service paths reject
upgrades. Redis sockets, Slack Socket Mode, interactive pages, upstream proxying
and outbound delivery remain unavailable. Cookies, redirects, active HTML and
custom response headers are filtered. Generated vendor links may require rebasing.

| Scope | Fixed limits |
| --- | --- |
| Service | 30,000 admitted calls including controls per UTC day, 500 creations per UTC day |
| Creation | 10 per connecting IP per UTC hour, including deleted fleets |
| Fleet | 120 vendor requests per minute, 2,000 per UTC day, 20 namespaces |
| State | 5,000,000 bytes of serialized service snapshots in aggregate, 48 hours idle |
| Transport | 256 KiB upload within 10 seconds, 3 seconds to start answering, 3 seconds to read up to 1 MiB of response |

Limits use fixed windows. Timed 429 responses include `Retry-After` in seconds. A full
namespace list requires a reset. A slow upload returns 408, a large request 413, an
oversized response 502 and a state overflow 507. Failures can occur earlier at platform
CPU, memory or account limits. The free service prioritizes small test suites. Delete
fleets promptly. Expired objects are erased by an alarm or on next access. SQLite point-in-time
recovery and provider retention can outlive logical deletion.

## State and upgrades

Each fleet has one SQLite index (`mockingbird.hosted-fleet/v1`). Each namespace and
service pair owns one [service document](../../packages/adapters/fleet/src/persistence.ts)
(`mockingbird.service-state/v1`). All six services use the same internal `default`
snapshot for records, sequences, clock, random state, controls and webhook state.
The gateway owns namespace selection. Public documents cannot replay admin settings
or import named snapshots.

The Worker buffers the response before committing. It writes changed 128 KiB chunks,
the document length and SHA-256, usage counters and last activity in one SQLite
transaction. A failed commit discards the speculative runtime. An unchanged GET
only updates usage. A mutation still serializes the affected document in full.
Treat an interrupted client connection as an unknown outcome. Check the result
before retrying a write.

The [reader](src/state.ts) accepts the original unversioned index and 1 MiB chunks.
Legacy entries get a checksum on their next changed write. On restore a missing row,
bad checksum or incompatible document returns 503 for that partition. Other partitions
remain available. For disposable data, reset the affected namespace to erase **all**
its services. With an unreadable index the owner can still delete the fleet. For
valuable fixtures, fix the reader before resetting or waiting for idle expiry.

Keep the [original synthetic fixtures](test/fixtures/hosted-v1.json) unchanged when
upgrading emulators. Add a fixture for each new format, deploy readers before writers
and exercise old data through real API calls and eviction. Package versions are
informational. A rollback must understand the active format and maintain its digests.
Rolling back to a writer that predates checksums can leave stale digests on changed
partitions.

### Permanent compatibility checks

The [shared snapshot contract](../../packages/service/core/STATE.md) defines the
readers and migration rules. The hosted profile also requires an explicit registry
entry, a matching service identity, one internal namespace, a sequence list and no
admin replay data. The original six-service fixture is pinned by SHA-256. Add
separate fixtures for new services and data versions. Keep the original fixture
and its assertions even after a service stops being offered.

Before release and deployment, [the rollback check](test/rollback.sh) extracts
the original runtime and fleet reader from commit `9be95aaa` and feeds them the
service documents saved by the new Worker. It compares records, sequences, random
streams and webhook state. The same workerd test reopens every service and calls
its API again. Run it locally from a full clone after building the hosted package.

```sh
bash sites/fleet/test/rollback.sh
```

The rollback check covers data decoding with the previous reader against today's
workspace dependencies. It does not start a previous production Worker. Before
rolling back, check which writer will handle each active format. The original
writer ignores the additive service tag and cannot maintain the checksum index.
If the index and document disagree, access returns 503 for that partition. Roll
forward to a compatible reader or reset the disposable namespace. Do not disable
digest verification to force a restore.

## Operation

The existing `mockingbird` Worker serves docs through its ASSETS binding and routes only
`https://fleet.mockingbird.codes` to the gateway. Both SQLite classes belong to that Worker. [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
require exact hostnames. A separate domain avoids taking over unrelated hosts with a zone-wide
wildcard. The gateway strips routing overrides, reserves controls, hashes the fleet capability
to name one SQLite Durable Object, and forwards vendor credentials unchanged. The object stores
an admin token digest. A separate singleton handles global admission and hourly hashed IP
counters. No queue, cron, user DNS updates or user-bound secrets are required.

From the repository root run

```sh
bun run setup
bunx turbo run build test typecheck lint --filter=@crvouga/mockingbird-hosted
bun run docs:build
(cd sites/docs && bunx wrangler deploy --dry-run)
bun run --cwd sites/fleet smoke
LIVE_FLEET=1 bun test ./sites/docs/e2e/fleet.e2e.ts
```

A local workerd run measured 60.7 ms for three parallel first Stripe creates, 3.2 ms for a
warm SDK retrieve, two snapshot writes (7,966 bytes) for two namespaces in the first fleet
and no snapshot rewrite on retrieval. Wrangler reported 771.40 KiB compressed across the
entry point and 15 split modules. These are local observations, not edge latency guarantees.

The last two commands use live synthetic data. The local suite runs the split production
modules in workerd and uses test-only SQLite inspection for eviction and time boundaries.
The [deployment workflow](../../.github/workflows/publish.yml) builds the workspace
emulators and docs together on main. Before the live SDK and browser tests, it waits for
`GET /healthz` to report the deployed Git SHA in `x-mockingbird-revision`. Only the
readiness GET is retried. [Scheduled checks](../../.github/workflows/hosted-fleet.yml)
probe the page and both SQLite objects every 15 minutes without creating fleets or
consuming admission quota. At 03:43 and 15:43 UTC a synthetic SDK run also creates
two fleets, exercises all six services and deletes the fleets. It checks the revision
when the main commit is at least 30 minutes old. Inspect failed runs for outages,
stale deployments and quota exhaustion.

To run the browser test against local SQLite objects, build both bundles above and start
these listeners in separate terminals from `sites/docs`. Use disposable local state.

```sh
bunx wrangler dev --local --local-protocol https --port 18781 --local-upstream mockingbird.codes
bunx wrangler dev --local --local-protocol https --port 18782 --inspector-port 19332 --local-upstream fleet.mockingbird.codes --log-level error
LOCAL_FLEET=1 bun test ./e2e/fleet.e2e.ts
```

Run `bun run cloudflare:setup` for the [guided credential checks](../../docs/SECRETS.md#cloudflare-setup).
Deployment and the manually dispatched credential check use the two Cloudflare
secrets. Gateway reconciliation also uses the Cloudflare API token for DNS.
The account accepts paid CPU limits. Before publishing, the deploy
script reads [existing spend policies](https://developers.cloudflare.com/api/billing/spend-policies/methods/list/)
with Account Billing Read on CLOUDFLARE_API_TOKEN. Manage spending amounts only in
[Cloudflare Billing → Spend Management](https://dash.cloudflare.com/?to=/:account/billing).
Every deployment checks that Workers and Durable Objects each have an enabled spending
limit. Changes to either amount require no repository update or redeployment. These limits
apply across the account. Alerts alone cannot block traffic. Enforcement can lag.
The deployment never changes billing settings.
To stop public access, remove the fleet custom domain in Workers & Pages and from the shared Wrangler config.
Keep the Worker for cleanup alarms. For a compatible rollback use the previous version in
Deployments, or revert the change and deploy from main. Preserve the SQLite class names and
migration history. A Worker rollback does not roll back persisted state.

## Cost model

Each admitted vendor call uses one Worker invocation, one shared admission call and one
fleet call. Warm reads still save quota metadata. Snapshot writes count changed partitions,
not SQLite billing rows. Four warm partitions per object bound retained service instances.
Code loads through dynamic imports. The API-only build removes browser and admin bundles.
There are no background flush timers. Namespace reset deletes stored partitions directly.

At 10,000 admitted calls per day over 30 days, allow about 300,000 Worker requests and
600,000 object requests plus alarms. At 100 ms active per object invocation this is about
7,680 GB-s at 128 MB. At ten rows written per call this is 3 million rows. These assumptions
fit within the $5 Workers Paid base inclusions in an otherwise idle account. Free has daily
limits, including 100,000 SQLite rows written, so writes can exhaust the allowance before
the application caps. Watch actual requests, CPU, duration, rows and storage in the dashboard.
Rejected traffic still invokes the edge and can reach the admission object. Application
quotas are not a dollar cap. Workers and Durable Objects have separate account-wide spending controls. Reassess before changing the plan or raising limits.

See [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/),
[Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)
and [spending limits](https://developers.cloudflare.com/workers/platform/spend-management/).
