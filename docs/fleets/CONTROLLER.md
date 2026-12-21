# Fleet controller

HTTP routes that act on every emulator in a fleet at once.

<!-- search: controller adminBase namespace reset snapshot restore clock advance metrics wait-until-idle fork events operations idempotency credentials inspect diagnostics 409 conflict step-next run-until assertions trace -->

Paths below are relative to `adminBase` in the ready file, for example `http://127.0.0.1:9000/__admin/fleet`. If you set an admin key, send it as `x-emulates-admin-key`. `GET` on `adminBase` itself lists the routes this version has.

```sh
BASE=http://127.0.0.1:9000/__admin/fleet
curl -X POST $BASE/namespaces/worker-1/reset
curl -X POST "$BASE/clock?namespace=worker-1" -H 'content-type: application/json' -d '{"advance":"1h"}'
```

Routes without a namespace in the path take `?namespace=`. The default is `default`.

## Namespaces

| Route | What it does |
| --- | --- |
| `GET /namespaces` | Lists them. |
| `POST /namespaces/{name}` | Creates one. `{"baseline":"<snapshot id>"}` starts it from a snapshot. |
| `DELETE /namespaces/{name}` | Deletes one. `default` and pinned namespaces are refused. |
| `POST /namespaces/{name}/reset` | Clears records, faults, pending work and the clock. |
| `POST /namespaces/{name}/fork` | Copies it to `{"destination":"copy"}`. |
| `POST /namespaces/{name}/policy` | `{"pinned":true}` protects it from deletion. |

## Snapshots

| Route | What it does |
| --- | --- |
| `POST /namespaces/{name}/snapshots` | Takes one. Accepts a `label` and a `services` list. |
| `GET /namespaces/{name}/snapshots` | Lists them. |
| `POST /namespaces/{name}/snapshots/{id}/restore` | Restores one. |
| `DELETE /namespaces/{name}/snapshots/{id}` | Deletes one. |

Snapshots live in the fleet's memory: the last 50, for up to 24 hours. Use an [archive](ARCHIVES.md) to keep one longer.

## Clock

| Route | What it does |
| --- | --- |
| `GET /clock` | Reads the clock. |
| `POST /clock` | Takes `set`, `freeze` and `advance` (milliseconds, or text such as `"1h"`). |
| `POST /time/step-next` | Moves Redis to its next key expiry or delayed job. |
| `POST /time/run-until` | Keeps stepping until `condition` is `"no-events"`, `"idle"` or `"checkpoint-ready"`. |

To step, freeze the clock first and pass `{"services":["redis"]}`. Emulators that cannot name their next event are refused.

The controller moves the emulators' clocks, not `Date.now()` in your app. BullMQ workers use your app's clock, so give them the same time in the test.

## When you get a 409

Reset, snapshot and restore refuse to run while something is still in progress: an open HTTP request, a Postgres session, a blocked Redis command, a running job, or a webhook on its way. The response names it. Close your pools and workers, then try again.

| Route | What it does |
| --- | --- |
| `POST /can-checkpoint` | Asks whether a snapshot would be accepted now. `timeoutMs` waits for it. |
| `POST /wait-until-idle` | 200 when nothing is pending, otherwise 409 with the reason. Queued jobs count as pending here. |
| `GET /metrics` | Open requests, connections, jobs, webhooks and unmatched requests for each service. |

If one service fails during an operation, the others are put back. If that also fails, the namespace stays locked until you reset or restore it. Other namespaces keep working.

## Inspect

| Route | What it does |
| --- | --- |
| `GET /inspect?service={name}` | Lists Postgres tables or Redis keys. Add `collection`, `offset` and `limit` to read rows. |
| `GET /diagnostics` | A report without credentials or request bodies, safe to attach to a bug. |
| `GET /events` | A server-sent event stream of what the controller does. |
| `GET /operations` | Recent operations and their results. |

## Assertions and traces

`POST /assertions/baseline` marks a point in time. `POST /assertions/{id}/check` then reports the unmatched requests, faults and failed webhooks since that point.

`POST /trace/start` and `/trace/stop` record requests so that `replayFleetTrace` can play them against another fleet. Start the fleet with `trace: true` to allow it.

## Retries and errors

Send `Idempotency-Key` with a POST to make it safe to repeat. The controller remembers keys for an hour.

Every error has this shape:

```json
{ "error": { "type": "emulates_admin", "code": "conflict", "message": "…" } }
```

| Status | Code |
| --- | --- |
| 400 | `invalid_request` |
| 401 | `unauthorized` |
| 403 | `forbidden` |
| 404 | `not_found` |
| 409 | `conflict` |
| 413 | `too_large` |
| 429 | `quota_exceeded` |
| 500 | `operation_failed` |
| 503 | `unavailable` |

## Limited credentials

An admin can hand out a key that does less. `POST /credentials` takes `namespaces`, `actions` (`read`, `reset`, `restore`, `snapshot`, `control`) and `ttlMs`, up to one day. It returns a `credential` to send as the admin key. `DELETE /credentials/{id}` revokes it.

```sh
curl -X POST $BASE/credentials -H "x-emulates-admin-key: $EMULATES_ADMIN_KEY" \
  -H 'content-type: application/json' \
  -d '{"namespaces":["worker-1"],"actions":["read","reset"],"ttlMs":3600000}'
```

## Health

`GET /__admin/live` answers as soon as the controller runs. `GET /__admin/health` answers 200 only when every service is ready.
