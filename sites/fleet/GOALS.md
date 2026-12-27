# Goals for hosted fleets

This is the contract for `fleet.emulates.dev` and the TCP relay in `infra/tcp`.
Read it before changing either. [AGENTS.md](../../AGENTS.md) points here so a new
session does not need the goals restated.

Callers do not read this file. They follow the agent contract in
[docs/FREE_INFRA.md](../../docs/FREE_INFRA.md), which
[`scripts/llms-txt.ts`](../../scripts/llms-txt.ts) copies into `llms.txt`. Limits,
abuse layers, and the cost model are in [README.md](README.md). Rollout and funding
are in [OPERATIONS.md](OPERATIONS.md).

## What it is for

Free, public infrastructure for two workloads:

- Test environments: local development, CI, and short-lived dev sandboxes.
- Side projects and toys with little traffic.

It is not a production host. There is no SLA, no backups for users, and no
support for sustained traffic, large objects, or real deliveries. Prefer an
in-process fleet for CI. Use the public service when a URL is actually required.

It stays free and public forever: anonymous, no signup, no card, no account
wall. Do not add a login, a waitlist, a paid tier, or a pay-per-use API.

## Cheap enough to keep running

The target bill is the Workers paid minimum plus one smallest Droplet ($5 + $4
before extras). An attacker who spends every admission pool, every day of a
31-day month, must still land under the bound in [bench/ceiling.ts](bench/ceiling.ts)
(about $10.50, of which $9 is fixed). [test/ceiling.test.ts](test/ceiling.test.ts)
fails the build when a change crosses that bound or a billing cliff.

- The Droplet never grows. If the smallest size sells out, keep the same price
  in another region. The [shared OpenTofu configuration](https://github.com/crvouga-organization/personal/tree/main/packages/infra/tofu/hosting)
  owns the gateway and its rollout.
- Every billed quantity has a hard pool: HTTP calls, TCP upgrades, TCP seconds,
  SQLite rows, hot storage, and archived bytes.
- Idle non-empty fleets sleep in R2 and hold no Durable Object storage or alarms.
  Empty and ephemeral fleets expire. Do not add a per-URL sweep, a global
  registry, or an alarm for an unused URL.
- No outbound calls. Webhooks, status callbacks, and upstream proxying stay off.
  The bundle replaces ambient `fetch` and `WebSocket` via [src/offline.ts](src/offline.ts).
- Do not raise caps, add always-on objects, or take on a second host, region, or
  database to "make it feel faster." Measure the ceiling first.
- An operator usage cap may select only an existing pressure tier (0, 10, 25, 50,
  100). It cannot outrank the latest spend report or raise a pool.

## Safe against anonymous abuse

Anyone on the internet can call it. Treat every request as hostile until it has
been rejected or paid for from a pool.

- Reject at the cheapest layer that can decide: edge rate limit, then isolate
  cache, then HMAC, then a Durable Object.
- A guessed URL must not spend a shared pool. Unsigned TCP keys are accepted
  only from the relay. Misses are reserved before the object is dialed, and
  in-flight guesses count, so a parallel burst cannot slip past the cap.
- One IPv4 address or one IPv6 /48 is one source. Per-source shares are one
  tenth of each daily pool.
- Browser origins serve one emulator. They do not expose the admin token, other
  services, or the database. Cookies on those origins stay host-only, `Secure`,
  and `SameSite=Lax`.
- Synthetic data only. Nothing is delivered, charged, or posted.

## Durable to maintain

- Ship readers before writers. Keep the pinned fixtures and
  [test/rollback.sh](test/rollback.sh) green. A fleet promised permanent
  retention keeps that promise across config changes. Permanent wire, token,
  archive, SQLite, and Postgres compatibility rules live in
  [COMPATIBILITY.md](COMPATIBILITY.md).
- Change a limit in the code, [README.md](README.md), the ceiling model, and the
  agent contract in [docs/FREE_INFRA.md](../../docs/FREE_INFRA.md) together. Run
  `bun run llms:sync` so `llms.txt` matches. Do not leave a number only in prose.
- One Worker, the existing SQLite classes, and one relay. Do not start a
  parallel hosting stack.
- New hosted emulator: bounded memory and state, no timers that outlive the
  request, no egress. Say why in [src/services.ts](src/services.ts).
- Do not log client bytes, routing headers, tokens, or upstream error bodies.
