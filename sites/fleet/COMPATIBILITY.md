# Hosted Fleet Compatibility & Permanent Format Specification

This document freezes every permanent external and persisted contract of `fleet.emulates.dev` and `infra/tcp`. Read it alongside [GOALS.md](GOALS.md) and [STATE.md](../../packages/service/core/STATE.md) before modifying any wire protocol, token format, SQLite schema, archive format, or snapshot codec.

The core rule is SQLite-grade backward compatibility: **every shipped format is a permanent input**. Ship compatible readers before enabling a new writer, never regenerate an immutable golden fixture, and never silently drop or misinterpret data from an older or newer version.

---

## 1. Capability Tokens & Identifiers

Implemented in [src/capability.ts](src/capability.ts).

### v1 signed tokens (current writer)

64 lowercase hex characters (32 bytes):

| Hex slice | Bytes | Meaning |
| --- | --- | --- |
| `[0..2)` | 1 | Tag (`a3` = 3d, `a7` = 7d, `ad` = 45d, `af` = `0`/forever with 7d activation window) |
| `[2..10)` | 4 | Big-endian `uint32` Unix issue timestamp (seconds) |
| `[10..12)` | 1 | `uint8` index into append-only `templates[]` (`00..ff`, max 256 entries) |
| `[12..32)` | 10 | 80-bit CSPRNG nonce |
| `[32..64)` | 16 | Truncated `HMAC-SHA-512(secret, "fleet-v1/" + prefix)` |

Non-overlapping slices of the 512-bit HMAC output derive:
- `grant.id = prefix + tag[0..32)` (HTTP capability, 64 hex)
- `grant.database = prefix + tag[32..64)` (TCP password, 64 hex)
- `grant.admin = tag[64..128)` (owner Bearer token, 64 hex)

### Legacy unsigned IDs

- HTTP `id`: 32 lowercase hex chars (`isUnsignedId`).
- TCP password & DO name: `SHA-256(id)` (64 lowercase hex chars).
- `adminToken`: 64 lowercase hex chars, SHA-256 digest stored in `fleet.admin`.

### Key rotation

- `FLEET_SIGNING_KEY` signs new tokens and archives; `FLEET_PREVIOUS_SIGNING_KEYS` (comma-separated) verifies existing tokens and archives during/after rotation.
- Both `capability.ts` and `archive.ts` cache up to 64 `CryptoKey` entries with FIFO eviction.
- Archive v2 records `kid = SHA-256("fleet-kid-v1/" + secret)[0..8)` for direct key lookup before fallback.

### Future v2 token readiness

Both [infra/tcp/src/main.rs](../../infra/tcp/src/main.rs) and [src/negotiation.ts](src/negotiation.ts) already accept variable-length NUL-terminated URL-safe ASCII credentials (`[A-Za-z0-9_-]{32,128}`). Any future v2 signed token format should include an explicit version prefix, `kid`, `uint16` retention days, `uint8`/`uint16` template ID, reserved flags, and per-service domain-separated PRFs (`fleet-v2/tcp/<service>/<prefix>`), while keeping v1 `a[37df]` readable forever.

---

## 2. URLs, Browser Origins & DNS Label Budget

Implemented in [src/browser.ts](src/browser.ts) and [src/tcp.ts](src/tcp.ts).

- **API host**: `https://fleet.emulates.dev/f/<id>/<service>/<vendor-path>` (or header routing via `x-emulates-fleet` + `x-emulates-service` at the domain root).
- **Browser origins** (one per provider, `default` namespace only):
  `https://<alias>-<s|u><52-char-RFC4648-base32(SHA-256(id))>.emulates.dev`
  - Cloudflare Universal SSL `*.emulates.dev` covers a single subdomain level.
  - RFC 1035 caps each DNS label at **63 characters**. `52 + 1 + 1 = 54` bytes are consumed by `-<s|u><base32>`, leaving at most **9 characters** for `<alias>` (`google` = 60/63, `github` = 60/63, `oidc` = 58/63).
  - Adding a provider alias longer than 9 characters requires introducing a shorter hash tag (e.g., `t` + 160-bit 32-char base32, leaving 29 chars for aliases) while continuing to route existing `s`/`u` 52-char labels forever.
- **Database DSN**: `postgresql://postgres:<encodeURIComponent(id)>@db.emulates.dev:5432/postgres?sslmode=verify-full`.

---

## 3. Public HTTP Control-Plane Contract

- `POST /v1/fleets`:
  - Allowed query params (at most once each): `ephemeral` (`1`, `0`, `true`, `false`), `template` (member of `issuableTemplates`). Unknown, duplicate, or invalid query params return `400`.
  - Body must be empty (including 0-byte chunked) or `{}`. Rejects `content-encoding`.
  - Non-`POST` methods return `405` (unless header-routed with `x-emulates-fleet` + `x-emulates-service`).
- `GET /v1/fleets/<id>/status`, `POST /v1/fleets/<id>/reset`, `DELETE /v1/fleets/<id>`:
  - Reject any query parameters with `400` (`code: "unexpected_query"`).
  - `/status` returns `{ loaded, writes, bytes, namespaces, callsToday, state: "pending" | "active" | "cold" | "archived", retentionDays, limits, archived? }`.
  - `/reset` on a deep-sleeping fleet for a namespace absent from the archive returns `200 { ok: true }` without waking or deleting the R2 archive.
- `/v1/fleets/<id>/admin/<service>/<operation>`:
  - Single declarative route registry in `browser.ts`.
  - Fleet ID is validated before returning `405`.
  - Browser-origin services (`google`, `oidc`, `github`) reject non-`default` `x-emulates-namespace` with `400` (`code: "namespace_not_supported"`).
- **Error envelope**: All gateway, Budget, and Fleet errors return JSON `{ error: string, code?: string }` with `content-type: application/json`. Every timed `429` includes `Retry-After` in seconds.
- **Health & transparency**: Both `GET` and `HEAD` are supported on `/healthz` and `/v1/transparency`. Revision/TCP capability headers on `/healthz` are sent only when `response.ok`.
- **CORS / `Origin`**: `fleet.emulates.dev` is server-to-server; browser `Origin` headers other than `https://emulates.dev` receive `403` (`code: "origin_forbidden"`). `OPTIONS` emits `Access-Control-Allow-Methods: GET, HEAD, POST, DELETE, OPTIONS, PUT, PATCH` and `Vary: Origin`.
- **Header routing**: When both `x-emulates-fleet` and `x-emulates-service` are present (non-WebSocket), requests bypass control-plane paths and route directly to the vendor service (allowing S3 buckets named `v1`, `f`, or `healthz`). S3 response filtering tracks the routed service via an internal `WeakMap<Response, string>` rather than re-parsing URLs.
- **Activation & negative cache**: `/status`, `/reset`, and `/admin/*/outbox` never materialize unused signed fleets. Any live response on `fleet.emulates.dev` (including emulated vendor 404s without `x-emulates-missing: 1`) immediately clears the browser-origin `httpMisses` entry.

---

## 4. `FleetState` (`emulates.hosted-fleet/v1`)

Implemented in [src/state.ts](src/state.ts).

- Unknown top-level fields are **preserved** across read, merge, write-back, and R2 archive round-trips.
- Unknown nested fields inside `lease` are **preserved** across `mergeLease()`.
- Legacy upgrades:
  - Unversioned pre-`hashes` indices upgrade transparently in memory (`hashes[k] = null`); partitions without a digest skip digest checks until their next write (both HTTP and Postgres).
  - Legacy `<prefix>.hosted-fleet/v1` format tags normalize to `emulates.hosted-fleet/v1`.
- Retention: `readState()` accepts safe integers `0..3650`; `fleet.ts` parses `x-emulates-retention` over the same range.
- Shard affinity: Once `usage.shard` is persisted, **it always wins** over the gateway's `x-emulates-shard` header during lease updates, resets, and deletions, so future shard-count expansions cannot leak `r2_usage` or leases on old shards.
- Optional crash-recovery R2 accounting fields: `r2Op` (`^[a-f0-9-]{8,64}$`), `r2Pending` (non-negative safe integer), and `r2EraseOp` (`^[a-f0-9-]{8,64}$`). Malformed values are dropped cleanly on read, never rejecting older or newer states.
- Incompatible future `format` or `archiveVersion` values fail closed (`503`) while keeping authenticated `DELETE` available (with defensive raw JSON parsing to recover `r2Bytes`, `shard`, and `lease`).

---

## 5. R2 Archive Formats (`fleet/v1` & `fleet/v2`)

Implemented in [src/archive.ts](src/archive.ts).

- **v1 (`fleet/v1/<id>`, read-only legacy)**: raw `gzip(concat(sorted partitions))`, verified by exact byte length and SHA-256 stored in `state.cold`/`state.backing`.
- **v2 (`fleet/v2/<id>`, current writer)**:
  - R2 `customMetadata`: `{ v: "2", enc: "gzip", sha256, mac?, kid? }`.
    - `decodeV2()` rejects unknown `v` (`!== "2"`) and unknown `enc` (`!== "gzip"`).
    - `mac = HMAC-SHA-256(secret, "fleet-archive-v2/" + id + "/" + envelopeSha256)`.
    - Deep-sleep `loadDeep()` (no SQLite-pinned digest) strictly requires a valid `mac` when signing keys are configured and rejects empty `header.admin`.
    - SQLite-pinned cold `thaw(state)` passes `expectedDigest = state.cold`, permitting pre-signing-key unsigned v2 archives only when `header.payloadSha256 === expectedDigest`.
  - Uncompressed envelope:
    - `[0..4)`: ASCII magic `"MBF2"` (`0x4d 0x42 0x46 0x32`).
    - `[4..8)`: big-endian `uint32` `headerLen` (`2..262_144`).
    - `[8..8+headerLen)`: UTF-8 JSON `V2Header { format: "emulates.fleet-archive/v2", admin, usedAt, usage, payloadSha256 }`.
    - `[8+headerLen..)`: concatenated partitions in `Object.keys(usage.sizes).sort()` order.
- **Crash-safe R2 accounting**: `envelopeSha256`, `mac`, and `kid` are computed *before* `r2Account()`. `state.cold = "pending"`, `state.shard = shard`, `state.r2Op`, and `state.r2Pending` are persisted and synced *before* `r2Account(..., op)` and `R2.put`. `Budget`'s `POST /r2-archive` accepts optional `op` (idempotent replay returns `204`, tombstoned op returns `409`) and `revert` (reverses an applied delta once or tombstones an unseen op), backed by `r2_ops` with lazy 7-day cleanup; legacy `{ bytes, prev, permit? }` requests keep their exact behavior. `remove()` and `finishDeletion()` revert any pending `r2Op`/`revertOp` (and sync) before persisting/calling `erase(..., op)` (and sync), preventing leaks and double-decrements across crashes and RPC timeouts. `erase()` throws if `r2Account` does not return `"ok"`, letting the hourly alarm retry instead of silently leaking `r2_usage`.

---

## 6. Durable Object SQLite Tables

- **All `INSERT` statements** across `Fleet`, `Budget`, and `emulates_fleet` use explicit column lists.
- **No `INSERT OR REPLACE`** on mutable `Budget` config tables (`allowance`, `usage_cap` use `ON CONFLICT(id) DO UPDATE`) so rollback writes never wipe future columns.
- **Table checks** in `sqlite_master` always specify `type='table'`.
- **`fleet`**: created through centralized `ensureFleetTable()` (`CREATE TABLE IF NOT EXISTS fleet (admin BLOB, usedAt INTEGER, usage TEXT)`).
- **`retired`**: supports legacy 2-column `(until, pending)`, 4-column `(until, pending, bytes, shard)`, and current 6-column `(until, pending, bytes, shard, op, revertOp)` schemas, including `pending = 1`.
- **`r2_ops`** (in `Budget`): `(op TEXT PRIMARY KEY, day INTEGER, delta INTEGER, reverted INTEGER)`, lazily pruned after 7 days (`day < currentDay - 7`).
- **`emulates_fleet`**: legacy `<old>_fleet` table rename runs only when `emulates_fleet` does not already exist; `archive.ts` uses `DROP TABLE IF EXISTS emulates_fleet`.

---

## 7. PostgreSQL, Hibernation & TCP Relay

- **Persistence encodings** under `default/postgres`:
  1. Raw **PGMM v3** (`"PGMM"`, LE u32 `version = 3`): single DB `"postgres"` `< 32 KiB` or fallback full write.
     - `packKindOf` encodes non-safe-integer floats and `-0.0` as `PACK_FLOAT` (never truncated through `PACK_INT`).
     - Reader coerces `int8`, `money`, `time`, `timestamp`, `timestamptz`, and `xid8` back to `bigint` inside top-level columns, `PACK_TAGGED`, `pgarray`, and `pgrecord` (100% PGMM v3 compatible).
     - **AST shapes serialized inside PGMM v3 metadata** (views, defaults, generated cols, CHECK/EXCLUDE constraints, expression/partial indexes, triggers, functions, domains, RLS policies, partition keys/bounds, composites) are treated as a frozen contract and pinned by golden fixtures in CI.
  2. **MBDJ v1 journal** (`"MBDJ"`, LE u32 `version = 1`): physical post-evaluation row/catalog deltas chained with `SHA-256(ascii_hex_64(prev) || frame)`. Reserved header bytes `[28..32)` are verified `=== 0`. Explicit `BEGIN ... COMMIT` transactions inherit `TableData` durability tracking in `mergeWorkspace()` so commits append incremental frames.
  3. **JSON multi-DB envelope** (`emulates.service-state/v1` wrapping `emulates.postgres/v1`): `decodeImage()` enforces strict fail-closed key allowlists, single namespace, non-empty `databases`, empty `faults`, and strict base64 (matching `packages/adapters/fleet/src/persistence.ts`).
- **Default database protection**: `DROP DATABASE postgres` and `ALTER DATABASE postgres RENAME` fail with `55000`; `assemble()` falls back to the first sorted DB when `allowDatabaseSelection` is enabled so pre-existing corrupted images still boot.
- **Hosted clock & entropy**: Hosted Postgres boots with `new Database({ now: "system", random: "os" })`.
- **Hibernation checkpoints**:
  - `IdleState` v1 strictly validates all fields and rejects unknown keys on resume; `prepared` includes the unnamed `""` statement, so a session that used the extended query protocol still sleeps and can `Bind` it again after waking.
  - `TcpSessions` `Startup` attachments carry `v: 1` (reading `undefined | 1`), validate strictly per socket (closing only a corrupt socket rather than failing `connect()` with `503`), and measure UTF-8 byte length (`<= 1536` bytes) before serializing.
- **Relay protocol** (`infra/tcp/src/main.rs`):
  - `/v1/tcp/listeners` ignores unknown JSON fields (while keeping strict `service`/`port` validation and hardcoded `self.host:self.port` dialing).
  - Relay sends `x-emulates-relay-version: 1` on WebSocket upgrades.
  - Worker -> Relay WebSocket frame/message limit is permanently **8192 bytes** (`RELAY_MAX_FRAME_BYTES`).

---

## 8. Template Registry & Golden Fixtures

- `templates[]` in [src/capability.ts](src/capability.ts) is append-only; `issuableTemplates` controls creation separately from decoding.
- [templates.ts](templates.ts) refuses to overwrite any released key in [src/templates-v1.json](src/templates-v1.json).
- If a Worker rolls back past a newer template index, `authorize()` passes `unknown:<index>` so non-Postgres services keep answering.
- Immutable SHA-256-pinned fixtures exercised in CI:
  - `sites/fleet/test/fixtures/hosted-v1.json.gz` (6 original HTTP services; Airtable v1 default grant compatibility preserved without mutating v1 snapshots)
  - `sites/fleet/test/fixtures/hosted-v1-extended.json.gz` (remaining 7 HTTP services: `s3`, `twilio`, `oauth-google`, `oauth-oidc`, `github`, `tmdb`, `youtube`)
  - `sites/fleet/src/templates-v1.json` (all 4 released Postgres templates)
  - `packages/service/postgres/tests/fixtures/` (PGMM v3 rich catalog/types/ASTs, MBDJ v1 multi-frame journal, `emulates.postgres/v1` multi-DB JSON)
  - `sites/fleet/test/rollback.sh` (cross-version check against commit `9be95aaa`)

---

## 9. Two-Phase Rollout Checklist (Readers Before Writers)

1. For any additive change to an envelope/table/protocol, ship the reader first (accepting both old and new shapes) to **both** the Cloudflare Worker and the TCP relay (if affected).
2. Confirm rollback target supports the new format.
3. Enable the writer in a subsequent deploy.
4. For any incompatible change, introduce a new format version/key prefix (`fleet/v3`, `emulates.hosted-fleet/v2`, PGMM v4, `/v2/tcp/listeners`) and keep all older decoders and golden fixtures forever.
