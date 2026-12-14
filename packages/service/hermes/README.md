# @crvouga/mockingbird-service-hermes

> **Hermes Agent emulator** in isomorphic TypeScript: it runs in-process in Node, Bun, browsers, and Workers, with no Docker and no network. Part of [Mockingbird](https://mockingbird.codes), a catalog of emulators for the services your code depends on. [Docs, operation coverage and a live playground](https://mockingbird.codes/services/hermes).

Work-in-progress emulator for the Hermes Agent public peer-run API pinned to
`v2026.8.31`. Submission, polling and stop work with explicit synthetic lifecycle observations.
Opt-in fixtures add interactive runs, session history, and scripted events. No agent or inference runs.
[API_EVIDENCE.md](API_EVIDENCE.md) records source-backed semantics and gaps;
[SUPPORT.md](SUPPORT.md) records current operation support.

## Install

```sh
bun add @crvouga/mockingbird-service-hermes
```

## Usage

```ts
import { createServer } from "@crvouga/mockingbird-service-hermes/server"

// Test setup: the emulator on an ephemeral loopback port.
const server = await createServer({ seed: 42 })

// Application code: the peer HTTP client's base URL is server.url.
const baseUrl = server.url
const accepted = await fetch(`${baseUrl}/v1/runs`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ input: "synthetic prompt" }),
})
console.log(await accepted.json()) // { run_id, status: "started", replayed: false }
await server.close()
```

Use the portable `HermesAPI` class for provider routes alone. `createRuntime`
adds health, namespaces, admin controls, faults, clock, metrics, metadata-only
request journal, and shared Timeline checkpoints. It needs no Hermes installation,
provider account, prompt data, API key, or local service. Without a listener,
`createRuntime().fetch(request)` serves the same routes in-process.

The admin controls share the origin:

```ts
import { createServer } from "@crvouga/mockingbird-service-hermes/server"

const server = await createServer() // ephemeral loopback port
try {
  console.log(await (await fetch(`${server.url}/__admin/health`)).json())
} finally {
  await server.close()
}
```

The CLI is `mockingbird-hermes serve --port 8827`. Point a peer HTTP client's base
URL at `http://127.0.0.1:8827`; submission returns immediately while execution remains queued until scripted.
The Node entry is separate from the portable Fetch entry.

## Routes and controls

`POST /v1/runs` admits a run and `GET /v1/runs/{run_id}` polls it.
`POST /v1/runs/{run_id}/stop` requests interruption. Without a fixture profile, events, approval and steer
return an emulator-only 501 envelope with `error.type` of
`mockingbird_unsupported` and `error.code` of `operation_not_implemented`.
Missing runs use the pinned `run_not_found` 404 envelope. Unknown paths return
404. Emulator-only errors do not claim real Hermes rejection behavior.

- `GET /__admin/health` identifies the `hermes` runtime.
- Select isolated namespaces with `x-mockingbird-namespace` or `/__admin/ns/<name>/…`.
- `POST /__admin/reset` clears selected provider state and Timeline. Shared clock,
  faults and diagnostic journal retain their standard independent lifetimes.
- `POST /__admin/clock` controls the shared clock.
- `POST /__admin/faults` configures scoped operation/path/method fault rules;
  `DELETE /__admin/faults` clears them. Named Hermes presets are documented below.
- `GET /__admin/requests` exposes request metadata without bodies, query values
  or credentials. `DELETE /__admin/requests` clears selected diagnostic history.
- `POST /__admin/checkpoints` captures shared Timeline state. Checkout through
  `POST /__admin/branches/<name>/checkout` with `{ "checkpoint": "cp_…" }`.

The shared `adminKey` option controls admin access separately from fixture identities.

## API

The portable entry exports:

- `HermesAPI`: provider `fetch` and `reset`, with namespace and shared SQLite storage.
- `HERMES_NAMESPACE`: the default storage namespace, `hermes`.
- `createRuntime`: the standard service runtime and shared controls.
- `document`: annotated OpenAPI contract.
- `operationIds`: all inventoried operations.
- `supportedOperationIds`: implemented routes, including profile-specific fixtures.

The Node-only `/server` entry exports:

- `createServer`: returns `runtime`, `server`, `url`, `host`, `port`, and `close`.
- `DEFAULT_PORT`: CLI default 8827; programmatic calls default to an ephemeral port.
- `serveTarget`: shared CLI server target.

Types include `HermesAPIOptions`, `HermesRuntime`, `HermesRuntimeOptions`,
`OperationId`, `SupportedOperationId`, `HermesServer`, and `HermesServerOptions`.
The executable `mockingbird-hermes` provides `serve`.

## Script a run

```ts
import { createServer } from "@crvouga/mockingbird-service-hermes/server"

const server = await createServer({ seed: 42 })
const baseUrl = server.url
const json = { "content-type": "application/json" }

// Application code: submit a run.
const accepted = await fetch(`${baseUrl}/v1/runs`, {
  method: "POST",
  headers: json,
  body: JSON.stringify({ input: "synthetic prompt" }),
})
const { run_id } = (await accepted.json()) as { run_id: string }

// Test control: script the outcome. No agent runs, so nothing moves until you do.
await fetch(`${baseUrl}/__admin/hermes/runs/${run_id}/observe`, {
  method: "POST",
  headers: json,
  body: JSON.stringify({ status: "completed", output: "synthetic result" }),
})

// Application code: poll the run.
const status = await fetch(`${baseUrl}/v1/runs/${run_id}`)
console.log(await status.json())
await server.close()
```

Admission returns 202 `{ run_id, status: "started", replayed: false }`. The stored
status starts as `queued`. Repeated polling does not advance execution or time.
Use the same namespace on submission, observations and polling. Optional
`session_id` defaults to the run ID when absent or falsy. `model` defaults to
`hermes-agent` only when absent; an explicit null or empty value is retained, as
in the pinned handler. A valid `X-Hermes-Session-Key` is echoed without deriving a
conversation ID or authenticating credentials. Model routing is never executed.
IDs are deterministic opaque hex strings, separate from sessions.

The observation control accepts `status`: `queued`, `running`,
`waiting_for_approval`, `stopping`, `completed`, `failed`, `cancelled`, or
`interrupted`. It accepts optional `last_event`; `approval` only while waiting;
`error` only for failed/interrupted; and `output`, `usage`, `pending_steer` only
for completed. Usage has three nonnegative integer counts: `input_tokens`,
`output_tokens`, `total_tokens`. Completion defaults to empty output and zero counts.
Terminal observations cannot be changed (409); invalid control payloads return 400
without changing state. These are emulator controls, not additional Hermes routes.

Timestamps are Unix seconds from the shared clock. Run records and their identity
sequence use shared storage and Timeline; reset clears them. No timers, agent
handles or prompts are stored. Polling result content stays out of journals.
Malformed roots/final input elements, hosted rooms and invalid memory-scope headers
currently return explicit emulator-only 501 responses. See evidence for these limits.

## Idempotent submission and synthetic scope

Send `Idempotency-Key` to reserve a delivery. Identical retries return 202 with
the original run ID, its current status, `replayed: true`, and
`Idempotency-Replayed: true`. A changed payload with the same scoped key returns
409 `idempotency_key_conflict`. Concurrent identical requests reserve one run.
Empty/whitespace keys disable deduplication; other keys must contain 1–255 visible
ASCII characters after Python-style trimming. Validation errors reserve nothing.

The fingerprint covers the entire parsed JSON body, including unknown fields,
and the trimmed `X-Hermes-Session-Key`. Object key order does not matter; array
order and session/body changes do. Raw integer/float forms follow Python:
`1` and `1.0` conflict, `1.0` and `1e0` replay, and negative floating zero differs
from positive zero. Lone Unicode surrogates return an explicit emulator-only 501;
Python cannot UTF-8 encode that fingerprint either.

`POST /__admin/hermes/scope` with `{ "profile": "synthetic-profile",
"identity": "synthetic-listener" }` selects an explicit synthetic scope within
the current Mockingbird namespace. Defaults are `default` and
`unauthenticated-test-listener`. Use only synthetic labels, never credentials.
Changing scope isolates reservations and public polling; returning to it restores
access to its runs. Session IDs and memory keys are not scope selectors, and
bearer text is ignored by default. This control does not implement authentication.

Reservations and owners survive reconstructing a `HermesAPI` with the same
SQLite client and namespace. Terminal replay is verified after that modeled
adapter reconstruction. Actual process/disk durability and unfinished-run restart
outcomes are modeled by the explicit restart control below. Shared
Timeline restores scope, reservations and run records together; reset clears them.
No public key-lookup endpoint is added. Request bodies are hashed in memory and
not persisted; stored reservations contain the key, hash, run identity and durable observation.

## Stop and logical restart

`POST /v1/runs/{run_id}/stop` returns 200 `{ run_id, status: "stopping" }` for
locally active work. Repeated stop requests retain that intermediate state. Use
`observe` to script the eventual outcome: `cancelled` for acknowledged interruption,
`completed` when normal completion wins the race, or `failed` for execution failure.
Stopping a terminal run returns its full unchanged status, not a new cancellation.
Missing or inaccessible runs return 404 `run_not_found`.

`POST /__admin/hermes/restart` with `{ "owner": "stale" }` models loss of the
current namespace's gateway. It discards cached observations and retains surviving keyed durable
reservations across all synthetic profiles in that namespace. An unfinished keyed
run becomes `interrupted` when next polled, replayed or stopped, with
`The gateway restarted before this run settled.` and `run.interrupted`.
Its creation timestamp remains intact; its update timestamp reflects that first
observation. Terminal runs retain their status and result. Retrying an old delivery
key replays the interrupted run; a new key creates a different run.

Use `{ "owner": "alive" }` to model another live owner after gateway replacement.
Keyed observations stay unchanged, but stopping unfinished foreign work returns
409 `run_not_active`. An explicit `observe` can represent that owner's eventual
completion. Neither control reads PIDs, interrupts a real process, or runs an agent.
It is a logical scenario, not a process/disk durability guarantee. Shared Timeline
restores the owner flags and run/reservation state together.

## Retention and history

The controlled clock governs two independent retention layers. Cached `completed`,
`failed` and `cancelled` results expire when their update age is strictly greater
than one hour; equality survives and `interrupted` is excluded. The emulator evaluates
elapsed 60-second sweep ticks on admission or observation, without a background
process. `POST /__admin/hermes/sweep` with `{}` explicitly executes one sweep at the
current clock, returning `cacheRemoved` and `simulated: true`.

Keyed terminal reservations expire only when their durable update age is strictly
greater than 24 hours. Valid keyed admission triggers that pruning, including a
request that subsequently conflicts. Polling and keyless admission do not prune
durable rows. Active reservations never expire by age. Polling can recover a
retained durable result after cache eviction, even beyond 24 hours before pruning;
a cached result can also temporarily outlive its pruned reservation. Missing results
return the ordinary 404 `run_not_found`, without an invented expired state.

Same-status progress observations update cached timestamps but do not persist the
new progress payload unless a selected durable field changes. Logical restart
clears cached observations and hydrates only surviving durable rows. Timeline
restores both layers, ownership, the sweep schedule and controlled clock together.
These are shared-storage and logical-restart guarantees, not process-crash or disk
durability evidence. Hosted-room retention remains outside the subset.

## Fault and consumer scenarios

Use `POST /__admin/faults` with `{ "preset": "hermes_submit_accepted_drop" }` to
admit one new run and lose its response. The shared journal records acceptance and
its checkpoint even though delivery fails. Retry the same body and idempotency key
to recover the original run. Validation failures still return their normal errors.

Other one-shot presets are `hermes_poll_timeout` (delay one poll by 1000ms),
`hermes_throttled` (429 with the pinned default-capacity envelope), and
`hermes_draining` (503 with the pinned draining envelope). Both rejection presets
include `Retry-After: 1` and run before admission. These are explicit scenarios;
they do not automatically count capacity or simulate a real draining gateway.
To script an executor failure, use `observe` with `status: "failed"` and synthetic
`error` text, then poll or replay the same run.

The Node HTTP consumer fixture owns its disposable server and uses an independent
HTTP client to test lost responses, replay, polling, stopping, client deadlines and
expiry. It does not import Initiative or impose a consumer retry policy. Property
tests compare eligible peer operations and assert coverage; a seeded poll check
injects a schema-valid lifecycle divergence to test the comparator. Self-parity is
consistency evidence, not an independent Hermes runtime compatibility claim.

## Synthetic gateway fixtures

These extensions are a **best guess, not oracle-verified**. The existing oracle
tests the original peer subset only. See [API_EVIDENCE.md](API_EVIDENCE.md) for
the additional source pins. Pass `fixtures` to `createRuntime`, `createServer` or
`new HermesAPI`. For example, the following options enable a two-slot gateway
with two independent callers. Omit `identities` for the unauthenticated listener.

```json
{
  "fixtures": {
    "profile": "v0.22.5",
    "capacity": 2,
    "authFailure": 403,
    "identities": {
      "fixture-a": { "profile": "a", "identity": "first" },
      "fixture-b": { "profile": "b", "identity": "second" }
    }
  }
}
```

Send `Authorization: Bearer fixture-a` on provider requests. Unknown, revoked or
missing labels fail with 401 by default or 403 as configured. POST
`/__admin/hermes/revoke` with the profile and identity pair to revoke its access
in the selected namespace. Labels stay in configuration, outside snapshots.
Use synthetic values only. Reset clears revocations. Capacity counts active runs
in the namespace, across identities, including stopping work. Zero (default)
disables counting. Key replay precedes the 429 check. A rejected key remains free.

### Run controls

- Set `profile` to `v2026.8.31` for legacy approval via POST
  `/v1/runs/{id}/approval` with `{"choice":"deny","request_id":"p1"}` after
  observing `waiting_for_approval` with a matching `approval.request_id`.
- Set `profile` to `v2026.9.24` or `v0.22.5` for `GET /v1/capabilities`
  with `features.run_steer` enabled. POST `/v1/runs/{id}/steer` with
  `{"input":"synthetic guidance"}` while running. Observe `last_event` equal
  to `tool.started` to consume queued guidance. Otherwise terminal status
  includes `pending_steer`. Multiple queued messages are newline-separated.
- Both newer profiles accept `output`, `partial`, `turn_exit_reason`, `runtime`
  and `usage` on completed and failed observations. Runtime fields include
  `provider`, `model` and `requested.model`. In addition to the three required
  token counts, usage may include nonnegative integer `cache_read_tokens` and
  `cache_write_tokens`, strings `model`, `cost_status`, `cost_source` and
  nonnegative amounts `estimated_cost_usd` and `actual_cost_usd`. No prices
  are calculated. Partial completed answers are an explicit consumer fixture.
- In `v0.22.5`, observe `status: "running"` with `pending_controls` as below.
  Each observation supplying this array replaces it and resets its timeouts.
  Use a new prompt ID on replacement or advance `execution_generation` from
  its initial value 1. Approval prompts set status to `waiting_for_approval`.
  Virtual timeout removes expired prompts on the next poll or answer.

```json
{
  "status": "running",
  "pending_controls": [
    {"kind":"approval","prompt_id":"p1","description":"fixture","choices":["once","deny"],"timeout_s":30},
    {"kind":"clarify","prompt_id":"p2","question":"Color?","choices":["blue","red"],"multi_select":false}
  ]
}
```

POST exactly `{"choice":"deny","request_id":"p1","execution_generation":1}` to
`/v1/runs/{id}/approval` or `{"answer":"blue","request_id":"p2","execution_generation":1}`
to `/v1/runs/{id}/clarify`. Empty choices allow free text. Multi-select accepts
an array. The `hermes_clarify_accepted_drop` preset loses one accepted reply.
POST `/__admin/hermes/restart` with `{"run_id":"…"}` to strand one canonical
run as `unknown`. New turns in that session are blocked. POST the polled
`admission_id` and `execution_generation` to `/v1/runs/{id}/resolve-unknown`
to cancel only that admission.

### Streaming and session history

With any explicit profile, GET `/v1/runs/{id}/events` opens a single SSE reader.
POST `/__admin/hermes/runs/{id}/events` before or during the read with
`{"events":[{"event":"tool.started"},{"event":"tool.completed","error":true,"preview":"blocked"},{"event":"message.delta","delta":"part"}],"chunk_bytes":1,"drop":true}`.
Chunk size is optional. Drop closes without a final comment. Otherwise a terminal
observation emits the terminal frame and stream-closed comment. Move the namespace
clock through `/__admin/clock` by 10000 ms while idle for a keepalive. Unsubscribed
buffers expire after 300 seconds. Disconnect leaves execution and polling intact.

POST `/__admin/hermes/sessions/{id}` with `model`, optional ownership pair
`profile` and `identity`, and `messages` containing unique IDs, epoch-second
`timestamp`, `role` and any synthetic content, tool calls or display metadata.
GET `/api/sessions/{id}` reads model attribution. GET its `/messages` child
with `order=latest&limit=2&offset=0` returns the newest page in chronological
order, retaining insertion order on timestamp ties, with `has_more`. Maximum
page size is 500. History is explicit and independent of run retention. Neither
submission nor completion automatically appends transcript data.

For persisted cron history, seed each execution separately with `source:"cron"`,
`title`, `job_id`, epoch-second `started_at` and optional `last_active` and
`compacted`. IDs can be legacy cron names or opaque strings. The emulator uses
the explicit job ID and keeps history when a job pauses or a transient run
expires. GET `/api/sessions?source=cron&include_compacted=true&limit=2&offset=0`
filters by owner, source and compaction before taking the requested page. By
default compacted rows are hidden. Newest activity sorts first, with ties in
seed order. The default limit is 50 and maximum is 200. A successful empty
page has `data:[]`. Target `SessionList` with a 503 fault to simulate an outage.

DELETE `/api/sessions/{id}` removes the session and its messages, leaving any
run receipts independent. Success returns `hermes.session.deleted` with the ID
and `deleted:true`. The `hermes_session_already_gone` preset removes the row
after the initial lookup, yielding `deleted:false`. Use
`hermes_session_deleted_drop` to lose a successful acknowledgement. Retrying
then returns 404 `session_not_found`. An ordinary status fault targeting
`SessionDelete` leaves the session intact. Another owner gets 403.

### Scripted jobs

POST `/api/jobs` with `{"name":"demo","prompt":"fixture","schedule":"every 1m","deliver":"local","paused":true,"paused_reason":"later"}`.
GET `/api/jobs?include_disabled=true` to recover the ID after the
`hermes_job_accepted_drop` preset. GET, PATCH or DELETE `/api/jobs/{id}`.
POST `/pause`, `/resume` or `/run` under that resource. Schedules support
`every N` followed immediately by `s`, `m`, `h` or `d`, and minute cron
intervals dividing an hour such as `*/5 * * * *`. Other schedules return 501.
POST `/__admin/hermes/jobs/{id}/outcomes` to enqueue `{"status":"error","error":"failed"}`
or `{"status":"ok","delivery_error":"offline"}`. A manual run or scheduled tick
consumes one outcome, defaulting to success. A clock jump coalesces missed fires
into one tick. Paused jobs never fire on clock changes. Job prompts, scripted
messages, queued guidance and results enter snapshots, so use synthetic data.

## Deliberately not modelled

Run submission prompts, instructions and history are validated then discarded.
Synthetic result text can be stored by observation controls and is cleared by reset.
Kanban attempts, client intake/recovery policy, inference, Python dispatchers,
host tool execution and credential enforcement are excluded. There are no outgoing
webhooks, provider calls or agent processes. Public peer-run IDs will remain
separate from consumer intake and Kanban identities.

Source evidence is not runtime parity. Package/shared-control tests do not establish
compatibility with a real Hermes process. The opt-in
[pinned oracle](oracle/README.md) separately passed 33 documented public HTTP
comparisons, including a fresh-process SQLite restart; its substitutions and
limitations remain explicit. Keep this package WIP until independent Ready requirements are met.


## HTTP replay example

Start `mockingbird-hermes serve --port 8827`, then submit a synthetic delivery:

```sh
curl -sS http://127.0.0.1:8827/v1/runs \
  -H 'Content-Type: application/json' \
  -H 'Idempotency-Key: example-delivery' \
  -d '{"input":"synthetic prompt"}'
```

Repeating the identical request returns the same `run_id` and a replay header.
Poll `GET /v1/runs/<run_id>`; request interruption with
`POST /v1/runs/<run_id>/stop`. A stop response is intermediate. Complete the
scenario with `POST /__admin/hermes/runs/<run_id>/observe`, using a JSON body
such as `{ "status": "cancelled" }`, then poll again. Use only synthetic input
and result data. No Python dispatcher or Kanban integration is required.

## Verification and evidence

The package remains **WIP**. Only three operations participate in live parity. The shipped
[oracle guide](oracle/README.md), [source manifest](oracle/source-lock.json), and
[recorded comparisons](evidence/pinned-oracle.json) make the exact upstream pin
and substitutions inspectable. Run the oracle only after separately authorizing
its dependency, disposable database and process operations. Normal package tests
need none of those operations or provider credentials.

From this repository, run `bun test packages/service/hermes` and the package's
`typecheck`, `lint`, `generate:check`, `openapi:check`, `build`, `portability` and
`pack:check` scripts. Root `bun run check` also verifies catalog and generated
documentation freshness. The docs catalog playground uses the same portable
runtime; its state is local to the browser.
