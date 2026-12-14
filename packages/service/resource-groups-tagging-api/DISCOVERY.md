# @crvouga/emulates-service-resource-groups-tagging-api discovery

This is the installed-package index for coding agents and tooling. All relative links resolve
inside `node_modules/@crvouga/emulates-service-resource-groups-tagging-api/`; no repository checkout is needed to discover the emulator's
supported surface or documented behavior.

## Run it in a fleet

The recommended way to run this emulator is in a fleet, next to the other emulators the
application calls: one `emulates.json`, one process, each emulator on its own port.

```sh
npm install -D @crvouga/emulates-fleet @crvouga/emulates-service-resource-groups-tagging-api
```

`emulates.json` (add one entry per installed emulator; `"port": 0` picks a free port):

```json
{
  "services": {
    "resource-groups-tagging-api": { "port": 0 }
  }
}
```

```sh
npx emulates-fleet serve --config emulates.json --dashboard --ready-file ready.json
```

Read this emulator's URL from `services.<name>.url` in `ready.json` and point the client at it.
`adminBase` in the same file is the fleet controller, which resets, snapshots and restores every
emulator in one call, and `dashboard` is one page with every HTTP emulator's admin UI and the
notifications the application sent. The guide: <https://emulates.dev/docs/fleets>. The README covers running this
emulator alone or in-process.

## Capability and behavior sources

| Question | Authoritative file | What it contains |
| --- | --- | --- |
| Behaviour and integration | [`README.md`](README.md) | Routes, state transitions, auth, webhooks, controls, presets and deliberate omissions. |
| Exact capabilities | [`SUPPORT.md`](SUPPORT.md) | Supported, unsupported and parity-covered operations or commands, including reasons for gaps. |
| Wire contract | [`openapi.yaml`](openapi.yaml) | Machine-readable paths, methods, schemas, responses and parity annotations. |
| Public API | [`dist/index.d.ts`](dist/index.d.ts) | The installed package's exact TypeScript exports and signatures. |
| Package metadata | [`package.json`](package.json) | Runtime/entry-point claims, vendor links, parity scope/tier and `emulates.discovery`. |

Read these together: the contract/capability matrix says *what* is available, while the README
defines stateful behavior, lifecycle rules, test controls, and intentional oracle differences.
If prose and an executable surface disagree, report a parity mismatch instead of adding a
consumer-side workaround.

## Parity and oracle

- Declared parity surface: **Documented operations; LocalStack differential scenarios**.
- Parity tier: **cold** (the repository controls when live checks run).
- Oracle: **Live vendor API or sandbox**.
- Repository command: `bun run parity:service -- resource-groups-tagging-api`.
- Evidence model: Run from a Emulates checkout; credentials come only from .env.local or GitHub Actions secrets. Missing credentials exit 2.

The npm package contains evidence summaries and the exact contract, not credentials or the
repository-only parity harness. Self-parity/property and acceptance tests run in the Emulates
repository; live parity is an additional oracle check, not a substitute for the packaged matrix.

## Runtime introspection

- `GET /__admin/health`
- `GET /__admin`
- `GET /__admin/controls`
- `GET /__admin/state`
- `GET /__admin/requests`
- `GET /__admin/metrics`
- `GET /__admin/faults/presets`
- `GET /__admin/ui`

For HTTP services, use `x-emulates-namespace` (or the documented credential/path carrier) so
parallel tests do not share state. Admin state, journal, metrics and fault-preset endpoints are
designed for assertions and diagnosis by consuming test suites.

## Admin controls

Every HTTP emulator takes the same controls, and each means the same thing at boot
(`createRuntime({ adminControls })`, `serve --admin-controls`), over `/__admin`, and in a request header:

| Control | Admin API | Request header | Interface |
| --- | --- | --- | --- |
| Isolate state by key | `GET /__admin/namespaces` | `x-emulates-namespace: <key>` | [Namespaces](https://emulates.dev/docs/admin-controls/namespaces) |
| Reset to boot | `POST /__admin/reset` | `x-emulates-reset: true` | [Reset](https://emulates.dev/docs/admin-controls/reset) |
| Snapshot and restore | `POST /__admin/snapshots`, `POST /__admin/snapshots/<id>/restore` | `x-emulates-snapshot: <name>`, `x-emulates-restore: <name>` | [Snapshot and restore](https://emulates.dev/docs/admin-controls/snapshot-and-restore) |
| Move the clock | `POST /__admin/clock` | `x-emulates-time: <instant>`, `x-emulates-advance: <duration>` | [Clock](https://emulates.dev/docs/admin-controls/clock) |
| Read or branch from old state | `GET /__admin/timeline` | `x-emulates-at: <checkpoint>`, `x-emulates-branch: <name>` | [Checkpoints and branches](https://emulates.dev/docs/admin-controls/checkpoints-and-branches) |
| Inject a fault | `POST /__admin/faults` | `x-emulates-fault: <fault>` | [Faults](https://emulates.dev/docs/admin-controls/faults) |
| Latency and timeouts | `PUT /__admin/latency` | `x-emulates-delay: <duration>`, `x-emulates-timeout: <duration>` | [Latency and timeouts](https://emulates.dev/docs/admin-controls/latency-and-timeouts) |
| Replay from a seed | `PUT /__admin/controls` | `x-emulates-seed: <seed>` | [Seed and determinism](https://emulates.dev/docs/admin-controls/seed-and-determinism) |
| See what happened | `GET /__admin/requests`, `GET /__admin/state` | | [Journal, metrics and state](https://emulates.dev/docs/admin-controls/journal-and-state) |

`GET /__admin` lists every route and header with a one-line summary, and `GET /__admin/controls`
is the namespace's current control document. The same seed and the same requests give the same
bytes. Setting controls as an emulator starts is [Boot](https://emulates.dev/docs/admin-controls/boot); every route and header is in
the [Reference](https://emulates.dev/docs/admin-controls/reference). The full guide: <https://emulates.dev/docs/admin-controls>.

## Report a mismatch or missing capability

Follow the [agent reporting contract](https://github.com/crvouga-organization/emulates/blob/main/docs/REPORTING_ISSUES.md). Include package version,
operation/command, a minimal redacted request, actual emulator result, expected oracle result or vendor
documentation, and whether the mismatch appears in the matrix. Never include keys, tokens,
customer data, prompts, PHI, card data, or unredacted recordings.

Service key: `resource-groups-tagging-api`.
