# Shared TCP ingress

Goals and the rules for changing hosted fleets, including this relay, are in
[GOALS.md](../../sites/fleet/GOALS.md).

One stateless Rust relay serves all configured ports. The Worker returns native connection
strings in `tcpUrls` keyed by service. `databaseUrl` remains an alias for
`tcpUrls.postgres`. PostgreSQL is the only listener enabled today.

## Transport and routing

The relay terminates TLS on db.emulates.dev and dials only the fixed
fleet.emulates.dev endpoint over certificate-verified WSS. Every five minutes it
fetches the listener list from `/v1/tcp/listeners`. It validates the entire list
and binds new ports before swapping listeners. Fetch, validation and bind failures
keep the previous list. Removing a listener leaves existing connections running.

For PostgreSQL (`postgres`), the Rust relay performs the fixed STARTTLS, startup, and
64-hex password framing handshake locally in memory before dialing `/v1/postgres`,
cutting Worker invocations in half and dropping invalid or unencrypted probes before
touching Cloudflare (older relays can still use `/v1/tcp/postgres`). For dynamic
or additional TCP services, the relay opens a temporary control connection to
`/v1/tcp/<service>`. Only that Worker can request exact reads, send a greeting,
start TLS or return a routing capability and startup bytes. Client data is always
binary and cannot issue commands. Each negotiation has a 12-second deadline, 24
commands and a 16 KiB read/write allowance. The relay requires TLS before routing,
discards the control socket and connects directly to `/v1/<service>` with the
capability in a header. Steady-state traffic goes directly to the Fleet Durable Object.

The data connection also carries the client's address in `x-emulates-client`.
The Worker accepts it only from the relay's own address and charges that client's
[fair share](../../sites/fleet/README.md#abuse-resistance) of each TCP shard.
The Worker interprets the PostgreSQL SSLRequest and password. The Fleet object
checks that the capability names a live fleet, then runs the emulator and stores
its state. Credentials and data pass through the relay in memory. Never log
client bytes, routing headers or upstream error bodies.

## Adding a TCP service

1. Add a unique name and port to [tcp-routes.json](../../sites/fleet/src/tcp-routes.json).
   The list supports up to 32 listeners on ports 1024–65535. To reuse a port for a
   different service, remove the old listener and wait for a refresh first.
2. Register a handshake in [negotiation.ts](../../sites/fleet/src/negotiation.ts).
   Yield byte arrays for greetings, a byte count for reads, and `"tls"` at the
   upgrade boundary or first for direct TLS. Return the fleet key and startup bytes.
   Require encryption before requesting credentials. For protocols without startup
   data, the first client frame starts the emulator.
3. Register the connection URL builder and wire server in
   [tcp.ts](../../sites/fleet/src/tcp.ts). Keep protocol execution and persistence
   in the Fleet object. Exercise a stock client and verify reset and isolation.
4. Publish on main. The same configuration drives the firewall and TLS probes.
   Omit `starttls` for direct TLS. For a custom upgrade unsupported by OpenSSL,
   add a probe to [deploy.ts](deploy.ts). No Rust code or VM change is needed
   for an additional listener using this transport.

## Use with node-postgres

```js
import pg from "pg"

const response = await fetch("https://fleet.emulates.dev/v1/fleets", { method: "POST" })
if (!response.ok) throw Error("Fleet creation failed")
const { id, adminToken, databaseUrl } = await response.json()
if (!databaseUrl) throw Error("TCP hosting is disabled")

const pool = new pg.Pool({ connectionString: databaseUrl, max: 2 })
pool.on("error", () => console.warn("Idle database connection closed"))
try {
  await pool.query("select $1::int as answer", [42])
} finally {
  await pool.end()
}
```

Keep the URL, fleet ID and admin token private. Legacy fleet IDs reveal the database password. Signed credentials separate HTTP, TCP and owner access. The database password grants database access only. Use
synthetic data. The emulator supports a subset of PostgreSQL. Idle fleets expire
after seven idle days, or three for new signed URLs in limited mode. [Reset or delete](../../sites/fleet/README.md) with the admin token.
Resetting the default namespace closes sessions and removes the database.

Each connection uses a fleet call. Allow up to three concurrent sessions per fleet, 16
per source IP and 10,000 per gateway across protocols. Up to 64 handshakes run
at once with room for 512 waiting. Sessions end after 60 seconds without input
or 15 minutes total. Each allows 600 inbound frames, 256 KiB per inbound frame,
1 MiB total input and 4 MiB output. Reconnect after disconnects and check commit
outcomes before retrying writes.

The relay limit covers bursts. [Cloudflare admission and duration budgets](../../sites/fleet/README.md#cost-model)
apply independently. Reuse connections during active tests and close idle pools.
Each data direction consumes outbound transfer on the relay. Monitor transfer
separately, including TLS and WebSocket overhead. The 512 MiB plan includes
500 GiB monthly, so even one sustained MiB/s would exceed that allowance.

Storage shares the fleet's 5 MB serialized limit. The default/postgres partition
uses binary snapshots and bounded incremental journals. The legacy JSON envelope remains readable and supports multi-database clusters.
Each durable commit writes changed SQLite chunks and the SHA-256 index in one
transaction. Preserve both readers when evolving this format. Unsupported images
fail closed. HTTP services have independent partitions.

## Infrastructure lifecycle

[Publish](../../.github/workflows/publish.yml) runs on main. Provider access is
limited to Actions [credentials](../../docs/SECRETS.md#hosted-tcp-gateway).
Without DIGITALOCEAN_TOKEN, publishing omits database URLs and skips reconciliation.
Removing the secret does **not** stop billing. Keep credentials until teardown finishes.

- Change [stack.ts](stack.ts) for region, image, size, firewall and DNS. The tag,
  versioned name and DNS comments identify managed resources across retries.
  No separate state backend, SSH, container registry or manual resource creation is needed.
- The publish job caches the [relay](src/main.rs) by Rust sources and locked dependencies
  on Ubuntu 24.04. It publishes the binary as a content-addressed static asset on
  the existing site and verifies its SHA-256 before provisioning. Bootstrap checks
  that same digest before installing it. No compiler, JavaScript runtime or emulator
  runs on the VM. Changes to the binary or [cloud-init.sh](cloud-init.sh) replace
  the VM. Boot metadata contains no provider credentials. The firewall opens listener ports and
  TCP 80 for Let's Encrypt HTTP-01. Bootstrap accepts the Let's Encrypt subscriber
  agreement and obtains a certificate without email. Systemd supervises the process,
  caps `journald` disk growth to 64 MB / 14 days, prunes unused kernels/packages, enables
  `kernel.panic=10` and scheduled `04:30` kernel-update reboots, and Certbot renews the
  certificate automatically (restarting the gateway).
- DNS must point to the new machine for certificate issuance. Expect a possible
  interruption during replacement. The stack probes PostgreSQL TLS directly,
  restores the prior DNS target on a failed cutover, and waits 90 seconds before
  rechecking DNS and TLS and retiring the inactive VM. If rollback cannot be
  verified, both machines remain for recovery. Retry through main CI.
  The first rollout also discovers the legacy `emulates-postgres` tag and
  firewall. It retires the old VM before removing that firewall. The public DNS
  name and existing client URLs stay the same.
- Set [lifecycle.json](lifecycle.json) to `{"state":"absent"}` through review to
  remove the managed records, Droplets and firewall. The reusable tag remains.
  Set it back to `present` to recreate. Fleet data follows its existing expiry policy.

The [512 MiB Basic Droplet](https://www.digitalocean.com/pricing/droplets) costs
$4/month at the selected size plus any transfer overages and separate Cloudflare
usage. Replacements can temporarily bill two machines. A failed rollout may leave
both until recovery. One VM is a single point of failure.

## Verification

On Linux with stable Rust, rustfmt, CMake and a C compiler, build the hosted
Worker and docs and run `bash infra/tcp/check.sh`. It runs Rust and reconciliation
tests, exercises 2,048 TLS connections, and uses stock pg against two fleets across
a local Wrangler restart. The load harness adds direct TLS and server-first test
listeners, rejects malformed configuration and keeps existing sessions open.

For the full load test, allow 32,768 file descriptors, use a fresh writable cgroup
v2 leaf with memory accounting for the relay, and choose an allowed logical CPU.
Set `RELAY_CGROUP` to that leaf and `RELAY_CPU` to the CPU number. Use the service
limits of 270 MiB high and 320 MiB max. Omitting the variables runs without
affinity or group measurements.

```sh
RELAY_SESSIONS=10000 RELAY_ROUNDS=16 bash infra/tcp/check.sh
```

In one local single-CPU run, 10,000 TLS clients connected in batches of 64.
The relay cgroup used 222,312 KiB idle (22.2 KiB per connection) and peaked at
276,764 KiB. Peak process RSS was 168,004 KiB. The active phase completed
160,000 4 KiB echoes in 10.50 seconds using 5.98 CPU seconds. A burst of 512
reconnects and a final round trip on every socket also passed. The high watermark
triggered reclaim, with no out-of-memory kills. The load generator and WSS echo
endpoint ran outside the relay group. These numbers exclude the OS, other services,
real network latency and Cloudflare compute. They do not establish Droplet capacity.

No cloud credentials are required. The deployment runs this before provisioning
and runs [smoke.mjs](smoke.mjs) against the public service after enabling it.
[Scheduled checks](../../.github/workflows/hosted-fleet.yml) verify the certificate
every 15 minutes and run the full public database smoke test twice daily when
[healthz](https://fleet.emulates.dev/healthz) advertises PostgreSQL.

### Local hosted workload

After building the hosted Worker and release relay, run
`FLEET_LOAD=1 LOAD_FLEETS=10 LOAD_POOL=3 bash infra/tcp/local.sh` from the repo root.
The harness uses fresh local Wrangler storage, ten loopback source addresses for
database clients and TLS with a temporary CA. It never contacts hosted fleets.
Use pools of one or two for interactive development. Three tests the per-fleet limit.
Each phase runs closed-loop with one outstanding operation per client. The HTTP
phase uses one client per fleet. All phases run separately.

Two local runs on a shared development host using signed URLs produced these ranges.
The results include local Wrangler overhead and exclude Internet latency and provider billing.
Short bursts do not establish sustained production capacity.

| Phase | Operations per run | Throughput per second | p95 latency |
| --- | ---: | ---: | ---: |
| List emails over HTTP | 800 | 53–72 | 243–277 ms |
| Open PostgreSQL connections | 30 | 97–107 | 280–309 ms |
| Parameterized integer SELECT | 3,000 | 2,371–3,298 | 13–33 ms |
| Individual durable INSERT | 300 | 482–515 | 65–72 ms |
| COUNT over 30 rows | 1,500 | 3,185–3,251 | 12 ms |

Group fixture inserts in a transaction and commit promptly. Close idle pools.
See [capacity and costs](../../sites/fleet/OPERATIONS.md) for assumptions and limits.

### Cost protection before upstream connection

Every listener shares a monotonic token bucket with a 12,000-connection burst
and one new attempt per second sustained. Each source can burst to 48 and
refills at one per second, subject to the 16 simultaneous socket limit.
The bounded source table prunes lazily. Shared NAT users can encounter a limit
together. A connection must pass before TLS or a Worker upgrade.

The payload budget covers both outbound directions, with 16 KiB reserved per
negotiation, 96 bytes per data frame, a 2 GiB burst and 160 KiB/s refill
(about 409 GiB over 31 days). Exhaustion closes a stream. Check transaction
outcomes before retrying and use exponential backoff with jitter. The estimate
cannot meter provider bytes exactly. TCP retransmissions, unaccepted traffic,
protocol overhead and process restarts affect the actual bill. These limits
are shared in process and disappear on restart. No per-query identity lookup
or persistent application state is required on the gateway.

### Blocking preflight

Both the Hosted TCP E2E PR job and the production workflow run check.sh.
Production runs the suite on the checked-out main commit before the first
artifact staging upload, provider reconciliation or final Worker deployment.
Each of those steps requires the preflight's success outcome. Run
`bun infra/tcp/check-gate.ts` to check workflow ordering and negative fixtures
for a premature write, an unconditional write and a suppressed failure.
The repository's desired merge rules include Hosted TCP E2E. Enforcing it
on GitHub requires the repository operator to sync the ruleset separately.

The 10k load harness uses a synthetic WSS upstream. The separate end-to-end
test starts workerd with an isolated local Worker bundle. Its test-only control
changes the listener list returned over the same WSS polling path used
by the release relay. A stock pg client keeps the same backend while the relay
adds two ports, receives malformed and conflicting configurations, then removes
the ports. Both direct TLS and server-first TLS upgrade use Fleet objects. The
test checks identity, invalid credentials, budget rejection and recovery, and
continued service on existing sockets. The temporary handler and generated
credentials live outside the deployment directory. This tests a configuration
refresh locally. It does not simulate provider routing during a Worker rollout.
