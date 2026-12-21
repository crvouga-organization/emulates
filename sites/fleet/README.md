# Hosted fleets

Goals for this service, and the rules for changing it, are in [GOALS.md](GOALS.md).
Permanent format, token, archive, SQLite, and Postgres compatibility guarantees are specified in [COMPATIBILITY.md](COMPATIBILITY.md).
For local development, funding, capacity measurements, optional features and rollout, see the [operations guide](OPERATIONS.md).

Open [Create a fleet](https://emulates.dev/fleet/) or use the following Node 22+ script.
Use synthetic fixtures and fake vendor credentials only. Anyone with a base URL can read or
modify the fleet's emulated data across namespaces and services. Keep the URLs and admin token
in memory, out of source control, command lines, shared request logs, browser history and CI
output. The token cannot be recovered. The service has no signup, backups for users or SLA.

```js
const api = "https://fleet.emulates.dev/v1/fleets"
const created = await fetch(api, { method: "POST" })
if (!created.ok) throw Error("Fleet creation failed")
const { id, urls, adminToken } = await created.json()
const headers = { "x-emulates-namespace": "worker-1" }
const admin = { ...headers, authorization: "Bearer " + adminToken }
try {
  const result = await fetch(urls.stripe + "/v1/customers", {
    method: "POST",
    headers: { ...headers, authorization: "Bearer sk_test_emulates" },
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
the path at the domain root, send both `x-emulates-fleet: <id>` and
`x-emulates-service: <service>` to the same host. This also keeps the capability out of
vendor request URLs. The admin token belongs only in the control Authorization header. See
[the SDK smoke](test/smoke.ts) for a real Stripe client.

The namespace defaults to `default` and accepts 1–64 ASCII letters, digits, dots, underscores
or hyphens. A reset deletes that namespace across all services. GET the same admin URL with
`/status` in place of `/reset` to inspect warm services, snapshot writes and persisted bytes.
DELETE removes the entire fleet. The internal admin tree, including its namespace URL aliases,
is unavailable, with one exception: the captured inbox. Nothing is ever delivered, so email sent
through Resend and texts and Verify codes sent through Twilio stay in the fleet.
`GET /v1/fleets/<id>/admin/resend/outbox`, `/admin/twilio/outbox` and `/admin/slack/outbox`, with the admin token and
an optional namespace header, return them as `{ "messages": [...] }`. Each read is one request
against the fleet's limits. A namespace that never used the service answers an empty list without
loading it, and an unused signed grant answers an empty list without being created. The same
owner-only tree registers sign-in clients and accounts (`/admin/google|oidc/clients|accounts`,
GET or POST), mints Turnstile tokens (`POST /admin/turnstile/issue`, `GET /admin/turnstile/attempts`),
completes or expires Stripe Checkout Sessions (`POST /admin/stripe/checkout/sessions/<cs_id>/complete|expire`),
and seeds GitHub (`POST /admin/github/repositories|scenarios|refs/move`). Nothing else under
`/__admin` is reachable. Namespace separation is for concurrent tests. Create separate fleets for
independent trust boundaries.

## Browser origins

Sign-in with Google, generic OpenID Connect and GitHub (its OAuth app flow and REST API) need
pages, redirects and cookies, so they never answer on `fleet.emulates.dev`. Each fleet gets one
origin per provider, returned as `origins` at creation:
`https://<google|oidc|github>-<s|u><base32 sha256(id)>.emulates.dev`. The label routes to the
fleet's object, named by the same hash, without carrying the fleet key, so a visitor who sees it
reaches that one emulator in the `default` namespace and nothing else: no controls, no admin
tree, no other emulator, no database. The fleet must already exist. A signed fleet starts on its
first call on the API host, and an origin cannot start it, because it lacks the signed key: until
then it answers 404 with that hint. A miss is remembered for ten seconds, an unknown label
included, and only the one canonical spelling of a hash is accepted.

Pages keep the emulator's own nonce-based policy plus `frame-ancestors 'none'`, and a note on
every page says it is a test sign-in. Cookies are host-only and `Secure`. `Location`,
`WWW-Authenticate`, `Link`, GitHub scope and rate-limit headers and the emulator's CORS answers
pass through; everything else is filtered, nothing is indexed or cached. The OAuth emulator offers
no password fields, persists its RS256 signing key inside the fleet snapshot across sleep and
restarts, and redirects only to a client's exactly registered URIs. Browser origins share the
fleet's limits and admission. They ride the `*.emulates.dev/*` route and a proxied wildcard DNS record that
[`dns.ts`](dns.ts) keeps in place on deploy (the deploy token needs Zone DNS Edit).

## Scope and limits

The public allowlist is Airtable, Expo Push, Resend, S3, Slack, Stripe v1, Turnstile and
Twilio (Messaging, Verify and Lookup), TMDB v3 and YouTube Data v3 on the API host, and Google sign-in, OpenID Connect and
GitHub on [browser origins](#browser-origins). These are the repository's HTTP emulators with their
existing operation coverage. [Free infra](../../docs/FREE_INFRA.md) shows how an app points each
official SDK at its URL. When the
[TCP gateway](../../infra/tcp/README.md) is enabled, fleet creation also
returns private `tcpUrls` for the default namespace. `tcpUrls.postgres` and the
existing `databaseUrl` contain the same connection string. Its dedicated WebSocket
route carries PostgreSQL traffic to the same Fleet object, including `replication=database`
connections that stream `pgoutput` over CopyBoth. Each fleet holds at most two in-memory
replication slots of 4 MB retained changes each; eviction drops them. HTTP service paths reject
upgrades. Redis sockets, Slack Socket Mode, upstream proxying and outbound delivery remain
unavailable. On the API host, cookies, redirects, active HTML and custom response headers are
filtered. GitHub webhook deliveries are recorded and listed by the API, never sent. S3 responses keep `ETag`, `Last-Modified`, `Content-Length`, `Content-Encoding`, `Content-MD5`,
`Location`, range, `x-amz-*` metadata, protocol XML `Content-Type`, and safe stored content
types, except active types on `GetObject`/`HeadObject` (HTML, XML, SVG, JavaScript, WASM, PDF),
which stay `text/plain` under the sandbox policy. `aws-chunked` streaming uploads, `PostObject`,
small multipart uploads (no 5 MiB part floor), and V4 presigned URLs signed with `fixture`/`fixture`
work within the 256 KiB upload cap. S3 bucket notification listeners answer 501. Twilio status callbacks need egress and are never sent.
Generated vendor links may require rebasing.

| Scope | Fixed limits |
| --- | --- |
| HTTP | 30,000 admitted calls including controls per UTC day, excluding signed URL issuance |
| TCP | Up to 32,768 data upgrades and 48,000 active fleet-seconds (13.3 fleet-hours) per UTC day, split across 16 shards. Each message pays for 100 ms |
| Writes | 800,000 metered SQLite rows per UTC day across 16 shards, paid before each mutation, commit, new fleet and lease change, deletion included |
| Storage | 3.6 GB hot SQLite leased across 16 shards plus 9.0 GB archived R2 bytes (562.5 MB/shard, with top 15% reserved exclusively for existing fleets and 8 MB/shard/day net R2 growth cap). A new fleet needs a lease before it exists |
| Per source | One tenth of each daily pool: 3,000 HTTP calls (plus 100 owner controls), and per shard 204 TCP upgrades, 300 active seconds, 5,000 rows and 22.5 MB of new leases. 600 requests per minute at each Cloudflare location |
| Creation | Signed URLs, 60 per minute per source at each Cloudflare location. Legacy fallback 10 per IP per UTC hour and 500 per day |
| Fleet | 120 vendor requests per minute, 2,000 per UTC day, 20 namespaces |
| State | 5,000,000 bytes of serialized service snapshots in aggregate; non-empty fleets archive indefinitely (`forever`), seven idle days when empty or with `?ephemeral=1`, three on limited-mode URLs |
| Transport | 256 KiB upload within 10 seconds, 3 seconds to start answering, 3 seconds to read up to 1 MiB of response |

A source is one IPv4 address or one IPv6 /48, since tunnel brokers hand out a /48
for free. Per-source shares scale with the funding tier like the pools they divide.
Limits use fixed windows. Timed 429 responses include `Retry-After` in seconds. A full
namespace list requires a reset. A slow upload returns 408, a large request 413, an
oversized response 502 and a state overflow 507. Failures can occur earlier at platform
CPU, memory or account limits. The free service prioritizes small test suites. Delete
fleets promptly. Expired objects are erased by an alarm or on next access. SQLite point-in-time
recovery and provider retention can outlive logical deletion.

## State and upgrades

Each fleet has one SQLite index (`emulates.hosted-fleet/v1`). Each namespace and
service pair owns one [service document](../../packages/adapters/fleet/src/persistence.ts)
(`emulates.service-state/v1`). All six services use the same internal `default`
snapshot for records, sequences, clock, random state, controls and webhook state.
The gateway owns namespace selection. Public documents cannot replay admin settings
or import named snapshots.

The Worker buffers the response before committing. It writes changed 128 KiB chunks,
the document length and SHA-256, usage counters and last activity in one SQLite
transaction. A failed commit discards the speculative runtime. Unchanged warm HTTP
GETs defer metadata writes in memory (persisting hit rate limits and syncing at
most hourly or every 32 reads). A mutation still serializes the affected document
in full. A PostgreSQL commit writes its journal frame to SQLite before the engine
acknowledges it. Frames extend a tail chunk of up to 16 KiB, so each commit rewrites
one bounded chunk row plus the fleet row. The output gate holds the acknowledgement
until that write is durable, so no eviction, deploy or crash can lose an acknowledged
commit. A failed write refuses the commit and closes the sessions, which reopen from
the last durable image. Treat an interrupted client connection as an unknown outcome.
Check the result before retrying a write.

In `forever` mode, non-empty fleets freeze into a self-contained, gzip-compressed,
SHA-256 and HMAC-authenticated R2 archive (`fleet/v2/<id>`) after one idle hour,
release their SQLite storage lease, and clear all DO SQLite tables and alarms.
Sleeping side projects consume 0 DO SQLite bytes and 0 DO alarms, wake seamlessly
even past initial grant timestamps, and serve read-only HTTP or PostgreSQL queries
straight from verified R2 bytes without rematerializing SQLite. Empty fleets still
auto-expire after 7 idle days. Legacy `fleet/v1/<id>` archives, 32-hex capabilities,
and `a3`/`a7`/`ad` tokens remain readable and compatible.

Permanent retention is a promise to the data, not a deployment setting. Legacy
fleets created in `forever` mode record `retentionDays: 0`, deep archives record it
in their own header, and a deep archive is never expired on read. A non-empty
`retentionDays: 0` fleet never expires, even if `FLEET_RETENTION_DAYS` is rolled back
or the archive binding is removed; it then stays hot instead of sleeping. If a freeze
is interrupted, the fleet keeps serving its complete local copy while R2 is down and
retries the cleanup later.

The [reader](src/state.ts) accepts the original unversioned index and 1 MiB chunks.
Legacy entries get a checksum on their next changed write. On restore a missing row,
bad checksum or incompatible document returns 503 for that partition. Other partitions
remain available. For disposable data, reset the affected namespace to erase **all**
its services. With an unreadable index the owner can still delete the fleet. For
valuable fixtures, fix the reader before resetting or waiting for idle expiry.

Keep the [original synthetic fixtures](test/fixtures/hosted-v1.json.gz) unchanged when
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

The existing `emulates` Worker serves docs through its ASSETS binding and routes only
`https://fleet.emulates.dev` to the gateway. Both SQLite classes belong to that Worker. [Custom Domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/)
require exact hostnames. A separate domain avoids taking over unrelated hosts with a zone-wide
wildcard. The gateway strips routing overrides, reserves controls, hashes the fleet capability
to name one SQLite Durable Object, and forwards vendor credentials unchanged. The object stores
an admin token digest. A separate singleton handles HTTP admission and hourly hashed IP
counters. TCP uses 16 instances of the same Budget class. No queue, Worker cron, user DNS updates or user-bound secrets are required.

From the repository root run

```sh
bun run setup
bunx turbo run build test typecheck lint --filter=@crvouga/emulates-hosted
bun run docs:build
(cd sites/docs && bunx wrangler deploy --dry-run)
bun run --cwd sites/fleet smoke
bun run --cwd sites/fleet smoke:live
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
`GET /healthz` to report the deployed Git SHA in `x-emulates-revision`. Only the
readiness GET is retried. [Scheduled checks](../../.github/workflows/hosted-fleet.yml)
probe the page and both SQLite objects every 15 minutes without creating fleets or
consuming admission quota. At 03:43 and 15:43 UTC a synthetic SDK run also creates
two fleets, exercises all six services and deletes the fleets. It checks the revision
when the main commit is at least 30 minutes old. Inspect failed runs for outages,
stale deployments and quota exhaustion.

To run the browser test against local SQLite objects, build both bundles above and start
these listeners in separate terminals from `sites/docs`. Use disposable local state.

```sh
bunx wrangler dev --local --local-protocol https --port 18781 --local-upstream emulates.dev
bunx wrangler dev --local --local-protocol https --port 18782 --inspector-port 19332 --local-upstream fleet.emulates.dev --log-level error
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

## Abuse resistance

Every request is free and anonymous, so no single actor may be able to spend
the shared pools. Each layer rejects before the next, more expensive, one.

1. Two [Rate Limiting bindings](https://developers.cloudflare.com/workers/runtime-apis/bindings/rate-limit/)
   (`SOURCE_LIMIT`, `CREATE_LIMIT`) count per source and location on the same
   machine as the Worker, with no network hop and no Durable Object. They fail open,
   because the quotas behind them still bound cost.
2. Isolate-local negative caches remember a spent source share, a fleet over its own
   minute or daily limit, unknown unsigned/legacy 404 misses, and a closed pool until
   their reset time. A paused or spent funding tier is announced as a global closure,
   so gateways stop asking the singleton for a minute; owner controls still pass.
   Healthy `/healthz` probes are coalesced and cached for 10 seconds, failed ones for
   2 seconds, the public report for a minute (10 seconds after a failure), and static
   documentation assets bypass the Worker completely.
3. Signed keys are verified with HMAC before admission. An unsigned TCP key cannot be
   checked at the edge, so it is accepted only through the relay, whose per-address
   connection rate bounds guessing. Its Fleet object admits it only after the fleet
   proves to exist, and misses are negative-cached and throttled at 8/min per source
   and 64/min across every source (16/min for unsigned HTTP ids and browser origins).
   The allowance is reserved before the object is dialed. Requests still in flight
   count, so a parallel burst cannot exceed it. A fleet that answers releases the
   reservation. Guessed keys never spend a shared pool.
4. The Budget objects keep a keyed, daily-rotating 64-bit digest per source and
   reserve its share in blocks (adaptive `1 → 2 → 4 → 8 → 16` for HTTP calls, 16 for
   TCP calls, 60 for TCP seconds, and 128+ for metered rows), auto-recovering monthly
   spending pauses at UTC month rollover whenever the funded budget is positive. Eviction can
   only waste unused credits. Owner status and deletion get 100 calls of headroom.
5. Global HTTP and per-shard TCP, row, hot SQLite lease, and R2 archive byte pools
   cap every billed quantity, and the account spending blocks stay as the last guard.

Every pool is sized so that an attacker spending all of them, every day of a 31-day
month, still leaves the bill under $10.50 ($9 fixed). [bench/ceiling.ts](bench/ceiling.ts)
derives that bound from the constants, and [test/ceiling.test.ts](test/ceiling.test.ts)
fails the build when a change would cross a billing cliff or the bound.

- **Duration.** TCP seconds are reserved before use. Every TCP message is charged
  100 ms, the `limits.cpu_ms` one invocation may burn, because the Workers clock does
  not advance during CPU work.
- **Rows written.** HTTP mutations, PostgreSQL commits, new fleets and lease growth
  pay rows from their shard's daily pool first, twice for rows that a later deletion
  will write again. A spent pool answers 429 (PostgreSQL `53100 disk_full`) until the
  next UTC day. A Fleet remembers a refusal, so it does not ask again per write.
- **Storage.** Hot SQLite bytes are leased until 14 days past expiry (with
  atomic activation + lease + row reservation on `/charge` in 32 KiB steps), while R2
  archive bytes are tracked per shard within a 9.0 GB total cap (16 × 562.5 MB), reserving
  the top 15% exclusively for existing fleets and bounding net daily R2 growth to 8 MB/shard.
  A lost release, a crash or an expired fleet frees its SQLite lease when it ends. Bytes
  already held always renew. A full ceiling answers 507 (for R2 soft reserve, new grants
  can use `?ephemeral=1`; cooling defers with exponential `1d → 3d → 7d` backoff while
  keeping SQLite data intact).
- **Requests.** Admission, meter blocks, cached refusals and the relay's one new
  connection per second bound object requests.

The relay forwards each client's address in `x-emulates-client`. The Worker trusts
that header only from the relay's own address, the A record of `db.emulates.dev`
resolved over DNS-over-HTTPS and cached for its 60-second TTL. A resolver failure keeps
the last answer. Connections from a relay build without the header carry no source
and stay bounded by the relay's own per-address limits. Set `RELAY_ADDRESSES` to a
comma-separated list to bypass resolution, as the local harness does.

A distributed attacker with many addresses can still consume the pools, but only
at the rate of one tenth per address and never beyond the funded ceilings.
Spent pools cost availability for the rest of the UTC day, never money or data:
every counter resets daily and every lease ends.

One quantity has no application bound: requests that are rejected before any
object, from many addresses at once. They bill Worker requests ($0.30 per million
past 10 million) and gateway CPU. Cloudflare's DDoS protection absorbs volumetric
floods, and the Workers usage block caps the rest. Direct WebSocket clients that
bypass the relay fall under the same edge limits and caches.

## Cost model

### TCP

The [TCP budget](src/tcp-budget.ts) separates connection attempts from time spent
running emulators. The first hex digit of the fleet key selects one of 16 shards.
Each permits at most 2,048 data upgrades and 3,000 active fleet-seconds per UTC
day (2,400 with extended or permanent retention). The shard reserves blocks of 16 admissions and 60 seconds in SQLite before
spending them from memory. Eviction can waste unused credits. Skewed demand can
exhaust one shard early. HTTP and admin traffic have a separate allowance. Each
TCP upgrade still counts against the individual fleet's minute and daily limits.

Pending sockets and idle PostgreSQL sessions can [hibernate](https://developers.cloudflare.com/durable-objects/platform/pricing/).
Cloudflare stops duration billing when the object is idle and eligible, even before
eviction. The first second is piggybacked on `/tcp`, and subsequent renewals reserve
5s idle or 15s active slices. Up to three sockets share the running clock.
A drained, resumable session stores a bounded checkpoint in the WebSocket attachment
without a SQLite write. The last one to park cancels the renewal timer and can carry
unused credit through eviction. A wake consumes this credit once, within the same
UTC day. We debit elapsed time plus 100 ms per message, the most CPU one invocation
may use, because the Workers clock may not advance during CPU work.

A wake restores the backend ID, settings, wire prepared statements, sequence state
and remaining byte/frame limits before processing input. It never replays SQL.
Transactions, advisory locks, LISTEN subscriptions, cursors, partial frames and
state too large for a 2 KiB attachment keep the object awake. These sessions renew
in 15-second slices. Lost live state or a denied renewal closes the socket.
The relay still enforces 60 seconds idle and 15 minutes total. Direct WebSocket
clients are also checked on input and admission. Close unused pools, commit or
roll back promptly and check commit outcomes before retrying writes.

The 45-day / forever profile allows 10.7 active TCP fleet-hours per UTC day at full
allowance (16 shards × 2,400 seconds), leaving duration for archive uploads,
restores and cooling alarms. Idle retention is independent of this daily budget.
The seven-day profile allows 13.3 fleet-hours per day (16 shards × 3,000 seconds),
under one continuously active Fleet object. Both support bursts, not continuously
busy databases. At 0.128 GB per active object, spending either for 31 days with
every other pool also spent models well inside the 400,000 GB-s inclusion. Run
`bun bench/ceiling.ts` for the whole bound.
Each new TCP session normally opens two Worker WebSockets. Only the data upgrade
goes through admission. Incoming Durable Object messages are metered at 20 per
request. The existing account-wide usage blocks remain the final safeguards.

### Donation-funded operating target

Budget for the [Workers Paid minimum](https://developers.cloudflare.com/workers/platform/pricing/)
and [smallest Droplet](https://www.digitalocean.com/pricing/droplets) first
($5 + $4 per month before extras). Prefer local emulators for sustained or
high-volume suites. Use hosted fleets for short shared tests. Keep both account
spending blocks enabled and reserve funds for stored data and bandwidth.

For example, 20,000 sessions per day lasting five minutes each represent 1,667
connected hours per day. If each uses one second of actual Fleet duration, that
is 5.56 active hours per day or 76,800 GB-s over 30 days. This fits the duration
allowance with room for other work. Two Worker upgrades per session give 1.2M
requests per month. One admission, one Fleet upgrade, one reservation and ten
inbound data messages per session give about 2.1M DO requests per month, about
$0.30 above included requests on an otherwise unused account. This scenario
assumes gaps below the idle timeout, small resumable state and one reservation
per session. It is an illustration, not a throughput or cost guarantee.

Review actual billed GB-s, requests, CPU, row writes, stored bytes and transfer
each month. At 30 days the 400,000 included GB-s cover about 29 active hours
per day across the entire account. Target 13 or fewer for TCP to leave headroom.
The 13.3-hour (seven-day) and 10.7-hour (45-day / forever) pools keep TCP at that target. Revisit them only after
measuring the share spent on pinned sessions and the donations available.

### Light project capacity

One illustrative day with distributed usage and small snapshots:

| Workload | Fleets or runs | HTTP calls each | TCP sessions each | Active TCP seconds each |
| --- | ---: | ---: | ---: | ---: |
| Existing toy project | 300 | 20 | 5 | 10 |
| Existing development environment | 100 | 40 | 10 | 60 |
| Fresh CI environment | 200 | 62 including creation and deletion | 2 | 30 |

This consumes 22,400 HTTP calls, 200 creations, 2,900 TCP sessions and
4.17 active TCP fleet-hours before reservation losses. The existing fleets must
have been created on earlier days and used within their retention window. Legacy CI
runs from one shared IP are limited to ten starts per UTC hour. For repeated
tests, reuse a fleet per trusted project and reset it between runs. Avoid
sharing fleet credentials across trust boundaries. Run local suites in-process
when external clients do not need a public endpoint. These are planning inputs,
not a measurement of user behavior or Cloudflare usage.

### HTTP

Each admitted vendor call uses one Worker invocation, an adaptive isolate admission
block (averaging far less than one shared `Budget` call across bursts, starting at 1
so single-request callers waste zero credits), and one fleet call. Warm reads defer
SQLite metadata updates (0 SQLite writes per read, syncing every 32 reads or hourly).
Snapshot writes count changed partitions, not SQLite billing rows. Four warm partitions
per object bound retained service instances. Code loads through dynamic imports. The
API-only build removes browser and admin bundles. There are no background flush timers
for HTTP. Namespace reset deletes stored partitions directly.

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
