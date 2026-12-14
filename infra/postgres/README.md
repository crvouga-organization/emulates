# Hosted PostgreSQL ingress

The existing mockingbird Worker owns the emulator. A single stateless DigitalOcean
Droplet accepts PostgreSQL SSLRequest on db.mockingbird.codes:5432, verifies the
password shape inside TLS and forwards the startup packet and session over WSS
to the fixed fleet endpoint. The Fleet Durable Object checks that the fleet exists
and runs the repository's PostgreSQL emulator. No database runs on the VM.

## Use with node-postgres

```js
import pg from "pg"

const response = await fetch("https://fleet.mockingbird.codes/v1/fleets", { method: "POST" })
if (!response.ok) throw Error("Fleet creation failed")
const { id, adminToken, databaseUrl } = await response.json()
if (!databaseUrl) throw Error("PostgreSQL hosting is disabled")

const pool = new pg.Pool({ connectionString: databaseUrl, max: 3 })
pool.on("error", () => console.warn("Idle database connection closed"))
try {
  await pool.query("select $1::int as answer", [42])
} finally {
  await pool.end()
}
```

Keep the URL, fleet ID and admin token private. Anyone with the fleet ID can derive
the database password. The database password grants database access only. Use
synthetic data. The emulator supports a subset of PostgreSQL. Idle fleets expire
after 48 hours. [Reset or delete](../../sites/fleet/README.md) with the admin token.
Resetting the default namespace closes sessions and removes the database.

Each connection uses a fleet call. Allow six concurrent sessions per fleet, 16
per source IP and 128 per gateway. Sessions end after 60 seconds without input
or 15 minutes total. Each allows 600 inbound frames, 256 KiB per inbound frame,
1 MiB total input and 4 MiB output. Reconnect after disconnects and check commit
outcomes before retrying writes.

Storage shares the fleet's 5 MB serialized limit. The default/postgres partition
uses the native mockingbird.postgres/v1 image inside mockingbird.service-state/v1.
Each durable commit writes changed SQLite chunks and the SHA-256 index in one
transaction. Preserve both readers when evolving this format. Unsupported images
fail closed. HTTP services have independent partitions.

## Infrastructure lifecycle

[Publish](../../.github/workflows/publish.yml) runs on main. Provider access is
limited to Actions [credentials](../../docs/SECRETS.md#hosted-postgresql-gateway).
Without DIGITALOCEAN_TOKEN, publishing omits database URLs and skips reconciliation.
Removing the secret does **not** stop billing. Keep credentials until teardown finishes.

- Change [stack.ts](stack.ts) for region, image, size, firewall and DNS. The tag,
  versioned name and DNS comments identify managed resources across retries.
  No separate state backend, SSH, container registry or manual resource creation is needed.
- Change [gateway.mjs](gateway.mjs) or [cloud-init.sh](cloud-init.sh) to replace the VM.
  Boot metadata contains no provider credentials. The firewall opens TCP 5432 and
  TCP 80 for Let's Encrypt HTTP-01. Bootstrap accepts the Let's Encrypt subscriber
  agreement and obtains a certificate without email. Systemd supervises the process
  and Certbot renews the certificate. Renewal restarts the gateway.
- DNS must point to the new machine for certificate issuance. Expect a possible
  interruption during replacement. The stack probes PostgreSQL TLS directly,
  restores the prior DNS target on a failed cutover, and waits 90 seconds before
  rechecking ownership and retiring the previous VM. Retry through main CI.
- Set [lifecycle.json](lifecycle.json) to `{"state":"absent"}` through review to
  remove the managed records, Droplets and firewall. The reusable tag remains.
  Set it back to `present` to recreate. Fleet data follows its existing expiry policy.

The [512 MiB Basic Droplet](https://www.digitalocean.com/pricing/droplets) costs
$4/month at the selected size plus any transfer overages and separate Cloudflare
usage. Replacements can temporarily bill two machines. A failed rollout may leave
both until recovery. One VM is a single point of failure.

## Verification

After repository setup and `bun run docs:build`, run `bash infra/postgres/check.sh`.
It checks provider reconciliation with in-memory fakes, starts Wrangler and a local
TLS gateway, then uses stock pg against two fleets across a Worker restart.
No cloud credentials are required. The deployment runs this before provisioning
and runs [smoke.mjs](smoke.mjs) against the public service after enabling it.
[Scheduled checks](../../.github/workflows/hosted-fleet.yml) verify the certificate
every 15 minutes and run the full public database smoke test twice daily when
[healthz](https://fleet.mockingbird.codes/healthz) advertises PostgreSQL.
