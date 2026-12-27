# Free development hosting

The goals and the rules for changing this service are in [GOALS.md](GOALS.md).
Use synthetic data. Hosting is for development, demos and short tests, with no account,
credit card or production guarantees. The same limits apply to sponsors. The public
[hosting budget](https://emulates.dev/fleet/#funding) is part of the static docs.
Its aggregate API reads the global Budget object at most once per warm isolate per minute
under sequential load. It does not enumerate Fleet objects or require service admission.

## Local first

Install the workspace builds of `emulates/fleet` and
`emulates/postgres` in the consumer. Use the locally installed
binary, especially before a release with the new alias. Do not fetch an unrelated
unscoped package. Run `npx --no-install emulates create postgres` once and
`npx --no-install emulates start` for a loopback server on an available port.
The launcher reports the private connections file. The original emulates-fleet
commands still work. Either shortcut with `--hosted` issues a fresh remote fleet and
writes owner details to an exclusive file under .emulates, mode 0600. Delete it
and the hosted fleet when finished. For trusted CI suites use [localFleet and localFixture](local.ts)
in process. The latter restores a shared fixture between serialized tests, including
failed tests. Local work incurs no hosted calls or quotas.

## Rollout checklist

1. Publish readers and the existing [transport](../../infra/tcp/README.md) together.
   [Publish](../../.github/workflows/publish.yml) passes one tested build to the
   [shared hosting workflow](https://github.com/crvouga-organization/personal/blob/main/.github/workflows/hosting.yml).
   Personal owns adoption and staged rollout through OpenTofu.
   Preserve the Worker, its SQLite migrations, relay identity,
   domain and provider usage blocks. Keep old 32-hex HTTP capabilities, their database
   passwords and the JSON image reader. New binary writes require the new reader.
   Test both directions with representative data before any rollback.
2. Supply FLEET_SIGNING_KEY through [Actions secrets](../../docs/SECRETS.md).
   With no configured key the old issuance path stays available at 500 creations/day.
   With a key, POST /v1/fleets returns a signed capability without a per-fleet registry,
   alarm or database. The edge checks a cached global mode and a bounded 60/minute
   per-source isolate counter. This burst filter is best effort across isolates.
   Keep the key stable. To rotate cleanly without invalidating existing signed fleets or R2 v2
   archives, supply the retired secret(s) in comma-separated `FLEET_PREVIOUS_SIGNING_KEYS` while
   issuing new tokens and archive MACs under the new `FLEET_SIGNING_KEY`.
   There is no user recovery service for lost credentials.
3. The signed prefix binds issuance time, a random nonce, retention and template
   (`a3` = 3d limited, `a7` = 7d, `ad` = 45d, `af` = permanent saved state with a 7-day
   activation window; `?ephemeral=1` forces `a7` even in `forever` mode).
   Independent portions of an HMAC-SHA-512 authenticate HTTP, database and owner
   capabilities. Hash-derived object names have a separate signed namespace. The first
   service call materializes state. Unused grants expire after their activation window.
   Owner status and reset can operate on an empty or deep-sleeping fleet. Explicit
   deletion before initial expiry leaves a minimal revocation record until that deadline
   to prevent replay. Existing fleets renew on activity, and saved `forever` fleets
   deep-sleep in R2 with zero DO SQLite rows or alarms until woken again. TCP admission
   piggybacks the initial 1-second credit on `/tcp` and conservatively covers the
   maximum session lifetime. Status does not extend retention. Reset has no distinct
   count cap.
4. The optional query parameter template accepts empty, extensions, notes and demo.
   Reviewed [public SQL](templates.ts) includes pgcrypto, uuid-ossp, a schema and a fixture.
   Generate with `bun sites/fleet/templates.ts`. Keep released IDs and bytes immutable.
   Gzip snapshots are shared per isolate and opened privately. Untouched databases
   have no private image. The first mutation persists a private checkpoint including
   schema. Larger single-database images use bounded row deltas and periodic compaction.
   No arbitrary customer schema, extension, fixture or private delta is deduplicated.
   The 5,000,000-byte limit covers the fleet's combined serialized state.
5. Publish binds the private R2 Standard archive bucket `emulates-fleet-archive`. The active
   Cloudflare zone and spending limits must pass preflight first.
   [hosting.json](../../hosting.json) fixes the archive binding and sets
   `ARCHIVE_MIN_BYTES` to 1 for `forever`. Keep the bucket stable once in use.
   Do not configure automatic bucket expiration.
   After one idle hour, non-empty fleets gzip-compress their self-contained v2
   envelope (`fleet/v2/<id>`, including admin digest, metadata, SHA-256 and optional
   HMAC tag, remaining 100% backwards-compatible with `fleet/v1/<id>`). Read-back and
   digest verification precede eviction; in `forever` mode, the fleet releases its
   SQLite lease and deletes all DO SQLite tables and alarms (`0` DO footprint while
   asleep). Cold reads verify R2 bytes in memory without rebuilding SQLite documents.
   A mutation restores unchanged siblings and the changed document in one transaction.
   The object input gate serializes restores. SQLite must sync before deleting a
   remote copy during reset. Failures preserve the authoritative data and fail
   closed. Expiry and owner deletion retry remote cleanup and release per-shard
   R2 byte tracking (capped at 9.0 GB across 16 shards). No bucket scans or periodic
   task per URL. Keep the binding until all archived fleets and pending deletes have
   drained. To stop new freezes first raise the threshold above 5 MB. Point-in-time
   recovery or provider retention may outlive logical deletion.
6. Verify the live mode and two test fleets before enabling traffic. The twice-daily
   smoke uses the same two fleets for HTTP and PostgreSQL. Intentional creation pauses
   can prevent this smoke. Health checks and public reporting stay independent of
   admission. Never roll back to a reader that cannot handle issued grants, archived
   documents or binary journals.

## Funding controls

The scheduled health workflow refreshes at 03:43 and 15:43 UTC and publish refreshes
after deployment. CI reads [Cloudflare spend policies](https://developers.cloudflare.com/api/billing/spend-policies/methods/list/)
and verifies both Workers and Durable Objects usage blocks. For an incomplete
or expired balance, CI reads that policy individually and checks its identity,
product and threshold. With the budget credentials available, run
`bun sites/fleet/pressure.ts check` to diagnose billing without changing allowances.
Personal preserves the Worker’s existing `BUDGET_VERIFIER` for the scoped control
credential derived in CI. Coordinate verifier changes with the hosting owner before
rotating the Cloudflare token. Budget updates are timestamped, limited to numeric aggregates and a
public account login, and recalculated on receipt. Old updates cannot overwrite newer
snapshots. Each of 16 shards and the HTTP coordinator applies its own update atomically.
A failed fan-out can leave mixed modes until the next successful refresh. Inspect the
workflow and rerun the refresh after recovery. Unknown or expired provider telemetry
keeps the last limits and timestamp. The public report exposes a separate `billing`
object with the check time, product statuses, configured ceiling and fixed estimate
until a valid snapshot supersedes it. A new installation starts with normal application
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

An optional verified **gbSeconds** integer on FLEET_REPORT supplies cumulative
account-wide Durable Object duration for the current UTC month. Use the provider
total including other applications. The dashboard shows the daily share remaining
before 360,000 GB-s. Crossing that target pauses new hosted work, leaving 40,000
GB-s for delayed reports and other activity. At 320,000 the controller limits
admission to 25%, at 340,000 to 10%, and a projected overrun halves admission
earlier. The strictest limit wins. Missing duration is unknown and leaves the
monetary and daily caps in force. Refresh the aggregate as consumption changes.
The spend-policy API alone cannot signal an impending duration overage.

| Pressure | HTTP and TCP daily caps | New connections per fleet | Effect |
| --- | ---: | ---: | --- |
| Below 75%, on pace | 100% | 3 | Seven idle days or 45 with the extended profile |
| Below 75%, projected overspend | 50% | 3 | Daily limits halved until spending recovers |
| 75% | 25% | 2 | Only newly signed URLs get three idle days |
| 90% | 10% | 1 | Pause creation and first activation, favor existing fleets |
| 100% | 0% | 0 | Pause new work, resets and lease renewals |

Set a usage cap at any time without a deploy. The cap is `0`, `10`, `25`, `50` or
`100` and never opens more than the last spend report. Admissions use the stricter
of the cap and that report. `clear` removes the cap. A new UTC month restores the
report to full allowance and leaves the cap in place. The same fan-out as a budget
refresh applies the cap on every shard. A failed fan-out can leave mixed modes
until the next successful update.

```sh
bun sites/fleet/pressure.ts usage 25
bun sites/fleet/pressure.ts usage clear
FLEET_USAGE=25 bun sites/fleet/pressure.ts refresh
```

`usage` needs the same Cloudflare token as a refresh and does not read billing, so
it still works when Cloudflare has no current billing period. A refresh with
`FLEET_USAGE` set reapplies the cap after it publishes figures.

Owner status and deletion retain access within the original HTTP ceiling. Promised
retention persists in every mode. Existing reservations run out, and signed issuance
can lag a change by a minute. An outstanding URL still needs fresh admission to activate.
UTC day counters roll independently of funding. A fresh report in a new UTC month
drops old receipts and can restore service. Provider periods may have different boundaries.
No monthly forecast guarantees a hard invoice. CPU, rejected requests, storage, R2,
bandwidth, monitoring, tax and reporting lag can cost money during pauses. Preserve
account usage blocks, monitor provider invoices and leave headroom for rounding.

## GitHub Sponsors and settlement

- The repository Sponsor button points to the [hosting panel](https://emulates.dev/fleet/#funding).
  Before enabling checkout, confirm the GitHub Sponsors profile accepts both
  monthly and one-time contributions. A redirect to an ordinary profile means
  checkout is unavailable. Leave SPONSORS_LOGIN unset to pause the link.
- Keep the public SPONSORS_LOGIN in [hosting.json](../../hosting.json) and the Actions
  variable of the same name aligned with the sponsored account. Set SPONSORS_TIERS
  to a comma-separated allowlist of project-exclusive GitHub tier node IDs, or
  `dedicated` for a single-project account. For shared tiers with ambiguous attribution,
  omit the mapping and supply project-only verified totals. Never assume the entire
  account supports this project.
- Configure the [sponsored account webhook](https://docs.github.com/en/sponsors/integrating-with-github-sponsors/configuring-webhooks-for-events-in-your-sponsored-account)
  for JSON sponsorship events at https://fleet.emulates.dev/v1/sponsors.
  Use the matching SPONSORS_WEBHOOK_SECRET. The Worker verifies SHA-256 HMAC of
  raw bytes and checks the recipient. Creation, edits including privacy, tier changes,
  scheduled tier changes, pending cancellations and cancellations only invalidate
  the estimate. Duplicates, gifts and out-of-order events can never credit funds.
  The public page lists sponsors whose GitHub sponsorship is public: login and tier
  amount only, at most 24, largest first. Private sponsorships stay in the counts
  and are never named. The gateway withholds the sponsor snapshot after invalidation,
  a recipient change, a UTC month boundary or 26 hours without reconciliation.
  Allow for cached reports. Reconciliation can publish during a billing outage
  without refreshing spend or changing admission. Emails, legal names and payment records are never fetched.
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
  donations (net monthly receipts), recurring (their recurring portion) and
  gbSeconds (cumulative account duration). Omit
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
bun run --cwd sites/fleet bench:idle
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
- One pinned relay CPU reached 10,000 TLS sessions at 17.48 s and 7.88 CPU seconds.
  Idle group memory was 222,976 KiB including accounted sockets, or 22.3 KiB per
  session. RSS was 147,544 KiB idle. 160,000 local 4 KiB echo exchanges took
  11.72 s and 7.16 CPU seconds. Reconnecting 512 clients took about 1.8 s and
  0.93 CPU seconds. Group peak was 271,496 KiB, peak RSS 168,384 KiB. The client,
  mock upstream, OS baseline and other daemons were outside that group. The 400 MiB
  whole-machine goal and real Droplet capacity remain unverified. The separate local
  Worker test used 30 PostgreSQL sessions on 10 fleets. The latest two runs reached 526–934 small
  reads/s and 98–121 commits/s. Prior runs reached 2,371–3,298 and 482–515 respectively.
  Shared-host results vary substantially. Test a real region before setting expectations.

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
can cut actual traffic sooner. The 10.7-hour forever/extended pool (13.3 hours on the seven-day
profile) counts active work, so ten seconds each could fit at most 3,840 runs/day
(4,800) before overhead and shard skew.
At two HTTP calls per run, HTTP allows only 15,000. A 60-call hosted CI suite fits
at most 500 times daily. Prefer local CI and use public URLs for integration smoke.

### One million mostly idle environments

The [idle model](bench/idle.ts) uses one million existing databases, a 45-day
average replacement interval, 150,000 extra visits/month, one hour hot for new data at 600 KB, up to 24 hours hot per changed revisit,
16 KB of retained SQLite metadata per fleet, and 256 KiB of relay output per session.
Budget two billed seconds across all objects per visit, three Worker calls at 2 ms
CPU each, ten Durable Object requests, 100 row reads and 30 writes. Include 500,000
extra calls to each platform per month. This represents direct TCP usage. An HTTP-heavy
mix will hit the daily HTTP ceiling earlier. Assumptions are deliberately visible.
A longer retention policy only reduces turnover for a fixed population. At a fixed
arrival rate it increases stored data. It does not automatically reduce the bill.

| Assumed average compressed data | Monthly total | Conditions |
| --- | ---: | --- |
| 100 KB | $14.87 | 816,667 visits, 209,067 GB-s, 199 GiB outbound |
| 100 KB | $14.27 | All revisits read-only |
| 397 KB | $20.38 | Less-compressible benchmark fixture |
| 25 KB | $13.48 | Same workload with smaller data |
| 25 KB | $16.68 | 31 days, 32 KB metadata, 3 seconds per visit |
| 100 KB | $27.37 | 4 seconds per visit, before automatic throttling |
| 25 KB | $25.98 | 4 seconds per visit, before automatic throttling |

The earlier $277.60 scenario in bench:cost assumes **six million** replacements a
month to maintain one million cold objects with five cold days, two hot days and
1 MiB transfer each. It is a different workload. The model includes no cross-tenant
deduplication. Avoid interpreting 1 million saved environments as daily active users.

Publish defaults to `forever` (deep-cold archival for saved fleets, `retentionDays: 0`)
and requires FLEET_SIGNING_KEY. Verify `retentionDays: 0` (or `45`/`7`)
and `tcpSeconds: 38400` at full allowance on `/v1/transparency`. Monitor compressed
sizes, paid storage and duration. Set FLEET_RETENTION_DAYS in hosting.json to 7 or 45 to roll back new
grants. The signed duration survives config changes. Limited-mode grants use three days,
and `?ephemeral=1` forces 7-day disposable grants. Keep the signing key and
bucket available to existing grants during rollback. This is a developer service.

- Only first activation spends extended creation credits, up to 600 per shard
  per UTC day, 9,600 overall. Once a shard reaches 85% R2 occupancy (`478.125 MB`),
  new `forever` activations return `507` advising `?ephemeral=1`, reserving the top 15%
  for existing permanently-saved fleets. Net R2 growth is also capped at `8 MB` per
  shard per UTC day, and failed R2 freeze attempts back off `1d → 3d → 7d`.
- The 16 shards each reserve up to 700 PUTs daily in 15-operation blocks.
  A 31-day month allows at most 347,200 permits before other applications and
  retries. Expired unused credits are lost. Admission failures keep the hot copy
  and spread retries across the next days. Monthly spending pauses with a positive
  funded budget automatically recover at UTC month rollover without waiting for CI.
- With extended retention, each shard admits 2,400 active TCP seconds per day.
  That leaves wide headroom for uploads, restores and cooling alarms well inside the
  400,000 GB-s allowance (bench/ceiling.ts). Watch the real account bill.
- The lifecycle alarm skips imminent expiry and waits a day between changed
  uploads. One private archive per fleet batches its namespaces and services.
  Each fleet deletes its own object with its metadata. A global deletion queue
  would add writes and RPCs for operations that are already free on R2. No
  global registry, recurring bucket scans or alarm for an unused URL.
- Normal mode now reduces admissions when month-to-date metered charges projected
  over the UTC month exceed the budget after buffer. Only variable charges are
  extrapolated. The dashboard shows the projection and sustainable daily amount.
  The forecast cannot see unreported storage, transfer or a sudden billing cliff.

Run the storage benchmark with 10, 1000 and 5000 rows. On local Bun SQLite, after
50 individual updates the fixtures compressed to 1,195, 17,585 and 69,525 bytes.
For the largest, allocated SQLite page bytes excluding free pages dropped from
901,120 to 8,192. That excludes provider metadata. Ten fresh read-only engine opens
per fixture produced no blob rewrites and no additional PUTs. These tests used real
gzip and a memory substitute for R2. The 25 KB case is a target, not an observed
customer average. Adding --varied generates deterministic high-entropy hex values.
The 1,000 and 5,000 row fixtures then compressed to 84,142 and 397,019 bytes.
The larger dropped from 884,736 to 8,192 allocated local bytes.

### Reproducible regression checks

Run bun test ./test/cost.test.ts from sites/fleet. The test gates storage and
wire bytes, avoiding timing assertions on shared CI. One local run opened 100
empty engines sequentially and ran 10,000 simple queries in 794 ms wall time
(1,129 ms CPU, 120,268 KiB process peak, 660,000 response bytes, zero data
writes). The same fixture used 2,113 changed rows and 3,021,157 bound bytes for
1,000 small commits in 1,084 ms. Ten cold opens reused one upload and made zero
SQLite changes. Local timings exclude remote calls, runtime billing and network
latency. The issuance helper generated a million unique signed grants and verified
1% in 5.304 s wall time, 9.178 s CPU. This measures local cryptography only.
No million-object provider test was performed.

A 90% local shift takes the modeled 10,000 daily developers down to 1,000
hosted. That cuts duration from 388,096 to 39,040 GB-s. The corresponding cost
falls from $9.60 to $9.00 because both scenarios fit the included duration in
a 30-day month. Fixed costs remain. At the $25 ceiling a year's reserve is $300.

Pricing inputs from [Workers](https://developers.cloudflare.com/workers/platform/pricing/),
[Durable Objects](https://developers.cloudflare.com/durable-objects/platform/pricing/),
[R2 Standard](https://developers.cloudflare.com/r2/pricing/) (using the announced
$0.0185/GB-month rate), [Droplets](https://www.digitalocean.com/pricing/droplets)
and [transfer](https://docs.digitalocean.com/platform/billing/bandwidth/).
Recheck rates, invoices and actual usage before changing any cap.

A three-run local comparison on the same 10,000 reads measured median peak
process RSS of 125,864 KiB with 2 KiB response buffers, 116,056 KiB with 256-byte
initial buffers and 128,532 KiB with 128-byte buffers. The 256-byte variant grows
to 2 KiB only when needed. Median read CPU was 1,094, 1,021 and 1,055 ms
respectively. These timings are noisy. The emulator still runs in a provider
isolate with its own memory accounting.

Lowering the journal threshold from 32 KiB to 8 KiB with an 8 KiB delta cap
reduced the 100-row fixture's bound bytes from 16.53 MB to 4.83 MB. It increased
changed rows from 2,000 to 2,199 and compressed size from 2,157 to 2,963 bytes.
Retain the existing threshold for small fixtures since writes and stored bytes
are billed and this trial also used more CPU.

### Interactive capacity planning from the terminal

From the repository root, run the following offline commands.

```sh
bun run cost:simulate --environments 1000000 --daily-active 5000 --storage 100kb --retention 45d
bun run cost:simulate --daily-active 10000 --local-percent 90 --days 31 --json
bun run cost:simulate --seconds 4 --changed-percent 25 --shared-gbs 50000 --budget-cents 2500
```

The defaults reproduce the $14.87 example. Storage uses decimal KB. Retention
is the modeled average lifetime, independent of the deployed URL policy.
Daily active is additional returning visits per day. Local share applies only
to those visits. The duration input sums work across objects. Shared GB-s
consume included duration once and previously billed duration blocks are
excluded from incremental charges. Other shared-account costs are outside
this estimate. The budget input changes the headroom display only.

At 10,000 daily returning visits with every visit changing its database,
turnover plus changes demand about 32,222 uploads daily, 3,422 more than
the extended profile allows. Deferral retains hot data. The model does not
price an accumulating backlog. At a 90% local shift the same population
needs about 23,222 uploads per day. JSON output includes the shortfall,
the upper bound for balanced shards and the first capacity constraint.
Additional skew, retries, blocked reservations and delayed metering can
all reduce useful capacity. A persistent activation shortfall means the
target population cannot be maintained at that lifetime.

For a future authorized trial, start with a bounded synthetic cohort, a
dedicated prefix and no customer traffic. Confirm the account spending
blocks and record current month-to-date totals before admitting traffic.
Compare measured SQLite size, R2 object counts and billed duration after
the reporting delay with the model. Stop new admissions if totals cannot
be read, any integrity check fails, projected spend exceeds the funded
ceiling or duration approaches the 320,000 GB-s reduction threshold.
Keep rollback credentials and the archive binding until cleanup is verified.
No live trial is part of local verification.
