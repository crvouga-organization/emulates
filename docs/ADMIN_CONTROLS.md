# Admin controls

Reset, snapshot, slow down, break or time-travel any HTTP emulator.

<!-- search: admin controls control plane __admin snapshot restore reset clock time travel faults latency timeout namespace isolation seed deterministic headers -->

The examples assume an emulator on `localhost:8787`:

```sh
npx emulates-stripe serve --port 8787
```

In a [fleet](FLEETS.md), each emulator has the same routes on its own port. The [fleet controller](fleets/CONTROLLER.md) applies the common ones to all of them at once.

## Find a control

| I want to | Page | Route, header or flag |
| --- | --- | --- |
| Give each test its own data | [Namespaces](admin-controls/NAMESPACES.md) | `x-emulates-namespace: worker-1` |
| Clear the data between tests | [Reset](admin-controls/RESET.md) | `POST /__admin/reset` |
| Save the data and put it back | [Snapshot and restore](admin-controls/SNAPSHOT_AND_RESTORE.md) | `POST /__admin/snapshots` |
| Set, freeze or move the time | [Clock](admin-controls/CLOCK.md) | `POST /__admin/clock` |
| Make requests fail | [Faults](admin-controls/FAULTS.md) | `POST /__admin/faults` |
| Make requests slow, or hang | [Latency and timeouts](admin-controls/LATENCY_AND_TIMEOUTS.md) | `PUT /__admin/latency` |
| See what my app sent | [Journal, metrics and state](admin-controls/JOURNAL_AND_STATE.md) | `GET /__admin/requests` |
| Get the same ids every run | [Seed and determinism](admin-controls/SEED_AND_DETERMINISM.md) | `--seed 7` |
| Go back to an earlier state, or branch from it | [Checkpoints and branches](admin-controls/CHECKPOINTS_AND_BRANCHES.md) | `x-emulates-at: <checkpoint>` |
| Control a single request | [Request headers](admin-controls/REQUEST_HEADERS.md) | `x-emulates-fault: 503` |
| Set several controls at once | [Control document](admin-controls/CONTROL_DOCUMENT.md) | `PUT /__admin/controls` |
| Start with controls already set | [Boot](admin-controls/BOOT.md) | `--clock`, `--latency`, `--fault` |
| Look up a route or an error | [Reference](admin-controls/REFERENCE.md) | `GET /__admin` |

## Three ways to set one

**Call a route.** It stays set until you change it or reset:

```bash
curl -X POST localhost:8787/__admin/snapshots -d '{"name": "baseline"}'
curl -X POST localhost:8787/__admin/clock -d '{"advance": "15m"}'
curl -X POST localhost:8787/__admin/faults -d '{"preset": "rate_limited", "count": 1}'
curl -X POST localhost:8787/__admin/snapshots/baseline/restore
```

**Send a header.** It applies to that request only:

```bash
curl -X POST localhost:8787/v1/charges \
  -H 'authorization: Bearer sk_test_emulates' \
  -H 'x-emulates-namespace: worker-3' \
  -H 'x-emulates-time: 2030-01-01T00:00:00Z' \
  -H 'x-emulates-fault: status=503; delay=2s'
```

**Set it at boot**, with flags or in code:

```bash
npx emulates-stripe serve --seed 7 --clock 2030-01-01T00:00:00Z --freeze \
  --latency 40ms --fault rate_limited
```

```ts
import { createRuntime } from "emulates/stripe"

const stripe = createRuntime({
  seed: 7,
  adminControls: {
    clock: { now: "2030-01-01T00:00:00Z", frozen: true },
    latency: "40ms",
    faults: [{ preset: "rate_limited", count: 1 }],
  },
})
```

`adminControls` is a [control document](admin-controls/CONTROL_DOCUMENT.md). `PUT /__admin/controls` takes the same JSON.

## In code

The object `createRuntime` returns has a method or property for each control:

| Control | Method |
| --- | --- |
| Reset | `reset(key?)` |
| Snapshots | `snapshots` |
| Clock | `clock`, `namespaceClock(key?)` |
| Faults and latency | `faults`, `applyPreset()`, `latency` |
| Journal | `journal`, `metrics`, `state(key?)` |
| Checkpoints | `checkpoint()`, `branch()`, `checkout()`, `timeline()` |
| Control document | `controls(key?)`, `configure(document, key?)` |
| Request headers | `headers(input)` |
| Namespaces | `namespaces()`, `dropNamespace(key)` |

## Rules

- Each namespace has its own data, clock, faults, latency, journal and snapshots. A request that names none uses `default`.
- A control the emulator cannot read, or a key it does not know, gets a 400 and changes nothing.
- Durations are milliseconds or text such as `"250ms"`, `"15m"` or `"3d"`. Times are epoch milliseconds or ISO 8601.
- Errors look like `{"error": {"type": "emulates_admin", "message": "…"}}`.
