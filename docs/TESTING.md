# Testing emulators against vendors

How the repo checks that an emulator behaves like the API it copies.

<!-- search: parity property-based testing fast-check fuzz differential contract live sandbox self-parity seed replay tiers hot warm cold -->

Tests make random but valid sequences of API calls from the vendor's OpenAPI spec, using [fast-check](https://fast-check.dev/). The same sequence runs in two places and the responses are compared, after ids, timestamps and tokens are normalized:

- **Self-parity** compares two copies of the emulator. It needs no credentials and runs in CI.
- **Live parity** compares the emulator with the vendor's sandbox. It needs sandbox keys.

The database emulators run the same SQL against real SQLite and PostgreSQL.

```ts
import { parity } from "@crvouga/emulates-parity"
import { document, StripeAPI } from "emulates/stripe"

const now = () => 1_700_000_000_000
const create = () => new StripeAPI({ now })
const reference = create()

await parity({
  provider: "stripe",
  spec: document,
  real: {
    baseUrl: "https://emulator.stripe.local",
    allowedHosts: ["emulator.stripe.local"],
    headers: () => ({ authorization: "Bearer sk_test_emulates" }),
    fetch: (request) => reference.fetch(request),
  },
  mock: { create },
})
```

## Replay a failure

A failing run is reduced to the shortest sequence that still fails, and the error prints its seed:

```bash
FC_SEED=12345 bun test
FC_SEED=12345 FC_NUM_RUNS=100 bun test
EMULATES_TRACE=1 bun run parity:stripe
```

## Live parity

Keys come from `.env.local`. If you have none, `bun run parity:remote -- <service>` runs it on GitHub with the repo's secrets. See [Secrets](SECRETS.md).

| Command | Sandbox | Credential |
| --- | --- | --- |
| `bun run parity:stripe` | `https://api.stripe.com` (test mode) | `STRIPE_SECRET_KEY` (`sk_test_*`) |
| `bun run parity:junction` | `https://api.sandbox.us.junction.com` | `JUNCTION_API_KEY` (`sk_us_*` / `sk_eu_*`) |
| `bun run parity:genebygene` | staging auth + API | `GENEBYGENE_CLIENT_ID` / `_CLIENT_SECRET` |
| `bun run parity:twilio` | `https://lookups.twilio.com` (free Lookup v2 only) | `TWILIO_ACCOUNT_SID` / `_AUTH_TOKEN` |
| `cd packages/service/oauth && bun run parity` | Google, Apple, Microsoft discovery/JWKS plus GitHub REST auth error | None; public, read-only metadata |
| `bun run parity:service -- <name…> \| --all \| --tier=<tier>` | each service's sandbox | `<NAME>_*` in env; reports `parity`, `diverged`, or `no credentials` per service |
| `bun run parity:remote -- <name…> \| --all \| --tier=<tier>` | each service's sandbox, on GitHub Actions | the repo's `<NAME>_*` secrets; nothing local. Dispatches the [Parity workflow](../.github/workflows/parity.yml) on the pushed branch and streams its log |
| `bun run verify:junction` | Junction sandbox | `emulates-junction verify`: corpus drift plus a stateful scenario; can run manually in the [Verify workflow](../.github/workflows/verify.yml) |

### Parity tiers

Live runs use up a vendor's rate limit, so each service says in its `package.json` how often it may run:

```json
"emulates": { "parityTier": "cold" }
```

| Tier | Runs |
| --- | --- |
| `hot` | After a merge to `main` that changes the service or a package it depends on. |
| `warm` | Every Monday at 06:17 UTC. |
| `cold` | Only by hand. This is the default. |

To promote a service, change that value and map its `<SERVICE>_*` secrets in [`parity.yml`](../.github/workflows/parity.yml). Without them the run reports `no credentials`, which is not a pass.

`bun run parity:tiers` lists every service's tier. `bun run parity:remote -- --tier=warm` runs a whole tier by hand.

Turborepo's graph decides what changed. Docs and tests never trigger a run. If a service reads a file outside its graph, list it in `emulates.parityInputs`.
