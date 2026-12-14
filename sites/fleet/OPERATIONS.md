# Free development hosting

Use synthetic data. Hosting is for development, demos and short tests, with no account,
credit card or production guarantees. The same limits apply to sponsors. The public
[hosting budget](https://mockingbird.codes/fleet/#funding) is part of the static docs.
Its aggregate API reads the global Budget object at most once per warm isolate per minute
under sequential load. It does not enumerate Fleet objects or require service admission.

## Local first

Install the workspace builds of `@crvouga/mockingbird-fleet` and
`@crvouga/mockingbird-service-postgres` in the consumer. Use the locally installed
binary, especially before a release with the new alias. Do not fetch an unrelated
unscoped package. Run `npx --no-install mockingbird create postgres` once and
`npx --no-install mockingbird start` for a loopback server on an available port.
The launcher reports the private connections file. The original mockingbird-fleet
commands still work. Either shortcut with `--hosted` issues a fresh remote fleet and
writes owner details to an exclusive file under .mockingbird, mode 0600. Delete it
and the hosted fleet when finished. For trusted CI suites use [localFleet and localFixture](local.ts)
in process. The latter restores a shared fixture between serialized tests, including
failed tests. Local work incurs no hosted calls or quotas.

## Rollout checklist

1. Deploy readers and the existing [transport](../../infra/tcp/README.md) through
   the normal staged release. Preserve the Worker, its SQLite migrations, relay identity,
   domain and provider usage blocks. Keep old 32-hex HTTP capabilities, their database
   passwords and the JSON image reader. New binary writes require the new reader.
   Test both directions with representative data before any rollback.
2. Supply FLEET_SIGNING_KEY through [Actions secrets](../../docs/SECRETS.md).
   With no configured key the old issuance path stays available at 500 creations/day.
   With a key, POST /v1/fleets returns a signed capability without a per-fleet registry,
   alarm or database. The edge checks a cached global mode and a bounded 60/minute
   per-source isolate counter. This burst filter is best effort across isolates.
   Keep the key stable. Rotation requires a versioned dual-reader transition first.
   There is no user recovery service for lost credentials.
3. The signed prefix binds issuance time, a random nonce, retention and template.
   Independent portions of an HMAC-SHA-512 authenticate HTTP, database and owner
   capabilities. Hash-derived object names have a separate signed namespace. The first
   service call materializes state. Unused grants expire after retentionDays. Owner
   status and reset can operate on an empty fleet. Explicit deletion before initial
   expiry leaves a minimal revocation record until that deadline to prevent replay.
   Existing fleets renew on activity. TCP admission conservatively covers the maximum
   session lifetime. Status does not extend retention. Reset has no distinct count cap.
4. The optional query parameter template accepts empty, extensions, notes and demo.
   Reviewed [public SQL](templates.ts) includes pgcrypto, uuid-ossp, a schema and a fixture.
   Generate with `bun sites/fleet/templates.ts`. Keep released IDs and bytes immutable.
   Gzip snapshots are shared per isolate and opened privately. Untouched databases
   have no private image. The first mutation persists a private checkpoint including
   schema. Larger single-database images use bounded row deltas and periodic compaction.
   No arbitrary customer schema, extension, fixture or private delta is deduplicated.
   The 5,000,000-byte limit covers the fleet's combined serialized state.
5. Archives are off by default. To opt in, bind an existing dedicated private R2
   Standard bucket via FLEET_ARCHIVE_BUCKET. Set ARCHIVE_MIN_BYTES to a positive
   byte threshold (default 524288). Do not configure automatic bucket expiration.
   After two idle days the lifecycle alarm can gzip the private documents. A durable
   pending marker precedes upload. Read-back, size and SHA-256 verification precede
   atomic eviction. On access the object input gate serializes restores. SQLite must
   sync before deleting the remote copy. Failures preserve the authoritative data
   and fail closed. Expiry and owner deletion retry remote cleanup. No bucket scans
   or periodic task per URL. Keep the binding until all archived fleets and pending
   deletes have drained. To stop new freezes first raise the threshold above 5 MB.
   Point-in-time recovery or provider retention may outlive logical deletion.
6. Verify the live mode and two test fleets before enabling traffic. The twice-daily
   smoke uses the same two fleets for HTTP and PostgreSQL. Intentional creation pauses
   can prevent this smoke. Health checks and public reporting stay independent of
   admission. Never roll back to a reader that cannot handle issued grants, archived
   documents or binary journals. This release does not provision resources.

## Funding controls

The scheduled health workflow refreshes at 03:43 and 15:43 UTC and publish refreshes
after deployment. CI reads [Cloudflare spend policies](https://developers.cloudflare.com/api/billing/spend-policies/methods/list/)
and verifies both Workers and Durable Objects usage blocks. The Worker has a verifier
for a scoped control credential derived in CI. Redeploy the verifier after rotating the
Cloudflare token. Budget updates are timestamped, limited to numeric aggregates and a
public account login, and recalculated on receipt. Old updates cannot overwrite newer
snapshots. Each of 16 shards and the HTTP coordinator applies its own update atomically.
A failed fan-out can leave mixed modes until the next successful refresh. Inspect the
workflow and rerun the refresh after recovery. Unknown or expired provider telemetry
keeps the last limits and timestamp. A new installation starts with normal application
caps. The dashboard marks old periods and reports older than 26 hours stale.

Set Actions repository variables in integer USD cents. Defaults are planning settings,
not funds on hand. FLEET_BUDGET_CENTS is the absolute application ceiling (2500),
FLEET_BASE_CENTS the independently funded allowance (defaults to the ceiling to preserve
existing operation), FLEET_FIXED_CENTS the fixed cost estimate (900), FLEET_LAG_CENTS
a safety margin (100), and FLEET_RESERVE_GOAL_CENTS the reserve target (30000).
Set base below ceiling to let verified support unlock capacity, or zero for receipts
only. Set fixed and lag to include other expected charges. No setting authorizes a
provider purchase. Compare the larger of verified costs and fixed plus reported usage,
add lag, and divide by the funded allowance. Take the worse of that ratio and either
provider policy's utilization. A zero budget pauses service.

| Pressure | HTTP and TCP daily caps | New connections per fleet | Effect |
| --- | ---: | ---: | --- |
| Below 75% | 100% | 3 | Seven idle days |
| 75% | 25% | 2 | Only newly signed URLs get three idle days |
| 90% | 10% | 1 | Pause creation and first activation, favor existing fleets |
| 100% | 0% | 0 | Pause new work, resets and lease renewals |

Owner status and deletion retain access within the original HTTP ceiling. Promised
retention persists in every mode. Existing reservations run out, and signed issuance
can lag a change by a minute. An outstanding URL still needs fresh admission to activate.
UTC day counters roll independently of funding. A fresh report in a new UTC month
drops old receipts and can restore service. Provider periods may have different boundaries.
No monthly forecast guarantees a hard invoice. CPU, rejected requests, storage, R2,
bandwidth, monitoring, tax and reporting lag can cost money during pauses. Preserve
account usage blocks, monitor provider invoices and leave headroom for rounding.

## GitHub Sponsors and settlement

- Set public SPONSORS_LOGIN to the sponsored user or organization. Set SPONSORS_TIERS
  to a comma-separated allowlist of project-exclusive GitHub tier node IDs, or
  `dedicated` for a single-project account. For shared tiers with ambiguous attribution,
  omit the mapping and supply project-only verified totals. Never assume the entire
  account supports this project.
- Configure the [sponsored account webhook](https://docs.github.com/en/sponsors/integrating-with-github-sponsors/configuring-webhooks-for-events-in-your-sponsored-account)
  for JSON sponsorship events at https://fleet.mockingbird.codes/v1/sponsors.
  Use the matching SPONSORS_WEBHOOK_SECRET. The Worker verifies SHA-256 HMAC of
  raw bytes and checks the recipient. Creation, edits including privacy, tier changes,
  scheduled tier changes, pending cancellations and cancellations only invalidate
  the estimate. Duplicates, gifts and out-of-order events can never credit funds.
  No recognition list or donor identities are stored or published.
- Give CI SPONSORS_READ_TOKEN authorized to read all relevant sponsorships including
  private support. [GraphQL](https://docs.github.com/en/graphql/reference/sponsors)
  reconciliation fetches up to 100 pages of 100, discards partial or stale results
  and stops on low quota. It estimates active recurring support and one-time tiers
  created this UTC month. Missing credentials, bad mappings or incomplete results
  must be investigated before relying on estimates. Check totals against the account.
  Webhooks and tier prices never authorize spending.
- Publish only verified aggregate values via FLEET_REPORT, a JSON object with asOf
  (UTC epoch milliseconds), spent (month-to-date infrastructure cost), reserve
  (current closing cash balance), active (distinct active environments this month),
  donations (net monthly receipts) and recurring (their recurring portion). Omit
  unknown fields. Active counts are operator supplied to avoid tracking users.
- For settlement, reconcile the provider statement privately, then replace the
  FLEET_PAYOUTS Actions secret with a complete project-only monthly JSON object
  containing asOf and records. Each record has a unique opaque id, kind (recurring
  or gift) and signed integer net cents after fees. Use distinct negative refund
  lines. Matching duplicates collapse. Conflicting IDs reject the import. Never
  include names or payment credentials. This verified ledger supersedes manual
  donations and recurring totals, without adding either twice. Use the same asOf
  for both sources. Replacing and rerunning is idempotent. Negative net amounts
  contribute no spend authority. Record uncovered losses in the reserve and base.
- Allocate 75% of confirmed net recurring receipts to available operations up to
  the ceiling, the remainder and gifts to reserves. After both the reserve goal and
  12 months of estimated spend are covered, allow 100% of recurring receipts up to
  the ceiling. With zero estimated cost runway is unknown. Reserve contributions
  are planned allocations, never a bank transfer or a second credit to closing cash.
- Suggested monthly tiers are $1 Supporter, $5 Contributor, $10 Infrastructure supporter,
  $25 Project sponsor, $100 Company sponsor and $500 Infrastructure partner. Publish
  them separately on the authorized account if desired. No feature or priority perks.

## Reproduction and capacity

From the repository root after setup and workspace build, run these local checks.

```sh
bun run --cwd sites/fleet bench:issue
bun sites/fleet/bench/storage.ts 5000 50
bun run --cwd sites/fleet bench:cost
bun run --cwd sites/fleet build
bun run --cwd sites/fleet test
bash sites/fleet/test/rollback.sh
FLEET_LOAD=1 LOAD_POOL=3 bash infra/tcp/local.sh
RELAY_SESSIONS=10000 RELAY_ROUNDS=16 bash infra/tcp/check.sh
```

Build the release relay before local.sh. See the [relay harness](../../infra/tcp/README.md)
for CPU affinity, fresh cgroup and descriptor requirements. Measurements on one shared
Linux host, separated by layer, gave the following results.

- 100,000 local signed grants with 1% database verification took 391 ms wall and
  746 ms process CPU after caching the key and combining signing work. The initial
  implementation took 1,269 ms wall and 2,095 ms CPU. This excludes HTTP and edge limits.
- Fifty single-row commits on a 5,000-row fixture reduced SQLite blob parameters from
  51,117,010 to 877,548 bytes and changed rows from 162 to 106. Wall time fell
  from 304 to 110 ms and CPU from 639 to 215 ms. Reopen rose from 13 to
  35 ms. On 500 commits, increasing the replay limit from 32 to 64 and 128 frames
  cut payloads from 13.51 to 7.20 and 4.04 MB. A 256-frame trial also used 4.04 MB
  with six more changed rows. Keep 128 frames and a separate 256 KiB bound. These are Bun in-memory SQLite measurements. The harness verifies recovery,
  injects an index failure and rejects corrupted bytes. Bound bytes are not billed rows.
- One pinned relay CPU accepted 10,000 TLS sessions in 16.08 s at 6.41 CPU seconds.
  Idle group memory was 221,852 KiB including accounted sockets, or 22.2 KiB per
  session. RSS was 147,656 KiB idle. 160,000 local 4 KiB echo exchanges took
  10.18 s and 6.06 CPU seconds. Reconnecting 512 clients took about 2 s and
  0.79 CPU seconds. Group peak was 276,884 KiB, peak RSS 167,432 KiB. The client,
  mock upstream, OS baseline and other daemons were outside that group. The 400 MiB
  whole-machine goal and real Droplet capacity remain unverified. The separate local
  Worker test used 30 PostgreSQL sessions on 10 fleets. It reached 2,371–3,298 small
  reads/s and 482–515 commits/s. Test a real region before setting expectations.

### Illustrative 30-day budget

The [calculator](bench/cost.ts) assumes an otherwise idle paid account, a $5 Worker
plan, one $4 gateway and 100,000 URL requests per month. A returning developer uses
two database sessions and two HTTP calls per day. Budget 14.5 object requests
including admission, two reservations per session, 20 inbound frames per session
and half an alarm daily. Assume 10 active seconds plus 0.1 s overhead, 2 ms Worker
CPU per invocation, 100 SQLite reads and 30 writes, 116 KB stored and 1 MiB outbound
per developer-day with the same database retained. Include 46,200 additional Worker
requests, 50,000 object calls and writes and 2,000 object seconds for control traffic.
Actual cache misses, probes, per-isolate activity and socket pinning can differ.

| Daily developers | Object GB-s | Monthly total | Per 1,000 |
| ---: | ---: | ---: | ---: |
| 0, issuance only | 256 | $9.00 | — |
| 1,000 | 39,040 | $9.00 | $9.00 |
| 5,000 | 194,176 | $9.30 | $1.86 |
| 10,000 | 388,096 | $9.60 | $0.96 |
| 10,000 at 11 seconds | 426,496 | $22.10 | $2.21 |

At 10,000 the model uses 20,000 of 30,000 HTTP calls/day, 20,000 TCP admissions,
100,000 active seconds before overhead and reservation losses, and 293 GiB/month.
The duration allocation is nearly gone. Even 31 days at the same rate can cross
400,000 GB-s and add $12.50. These are unconstrained scenarios. Budget reductions
can cut actual traffic sooner. The 96-hour normal guard counts active work, so
ten seconds each could fit at most 34,560 runs/day before overhead and shard skew.
At two HTTP calls per run, HTTP allows only 15,000. A 60-call hosted CI suite fits
at most 500 times daily. Prefer local CI and use public URLs for integration smoke.

A million cold 100 KB archives alone occupy 100 GB, about $1.67/month at the
conservative R2 rate after 10 GB included. That excludes metadata and churn.
Holding a million cold at steady state with five cold days and two hot days requires
six million new environments/month plus 400,000 hot at any time. Assuming 600 KB
uncompressed, 16 KB metadata each, one verified PUT/GET pair per archive, three Worker
and six object calls per cycle, 250 ms duration, 30 row writes and 1 MiB transfer,
the calculator gives **$277.60/month**, including about $24 for R2 and $183 for
SQLite. This exceeds normal admission. Do not enable archival for tiny fleets just
to reduce storage. Free-tier allowances are account-wide and may already be consumed.

Pricing inputs from [Workers](https://developers.cloudflare.com/workers/platform/pricing/),
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/),
[R2 Standard](https://developers.cloudflare.com/r2/pricing/) (using the announced
$0.0185/GB-month rate), [Droplets](https://www.digitalocean.com/pricing/droplets)
and [transfer](https://docs.digitalocean.com/platform/billing/bandwidth/).
Recheck rates, invoices and actual usage before changing any cap.
