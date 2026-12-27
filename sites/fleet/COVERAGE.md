# Hosted development coverage

Emulates owns the application and tests. Personal owns the OpenTofu infrastructure. Checks are local or synthetic unless explicitly stated. Production rollout, provider billing changes, live OAuth and paid resources are outside this work.

| Area | Status and code | Evidence or remaining check |
| --- | --- | --- |
| Generic TCP, direct TLS, upgrades, client/server greetings, dynamic listeners | Rust in infra/tcp, Worker negotiation.ts | local.sh, Cargo tests. Verify real Droplet memory and traffic before capacity claims |
| Connection abuse, bandwidth, backpressure | infra/tcp/src/limits.rs and main.rs | Cargo tests, synthetic TLS load. Process restart restores burst credit |
| Anonymous lazy grants, management, isolation | capability.ts, index.ts, fleet.ts | bench/issue.ts and test/local.test.ts. Legacy compatibility retained |
| SQLite, private incremental changes and public templates | postgres.ts, state.ts, template.ts | bench/storage.ts and local.sh. Only explicit public templates qualify |
| Hibernation and cold storage | tcp.ts, archive.ts | test/sleep.test.ts, test/local.test.ts, bench/storage.ts. Real R2 latency and storage accounting unverified |
| Retention and cleanup | fleet.ts, hosting.json | Preserve signed lifetimes. Publish uses permanent retention for saved fleets. No per-URL sweeps |
| Admission, pacing, rollover and provider safeguards | budget.ts, tcp-budget.ts, pressure.ts, report.ts | test/report.test.ts and test/tcp-budget.test.ts. Delayed metering cannot guarantee an invoice ceiling |
| Sponsors, receipts and public dashboard | webhook.ts, pressure.ts, docs/src/ui/funding.tsx | test/sponsors.test.ts, docs-site stories. No live account activation or payout verification |
| Local development and CI | development.test.ts, CLI | Existing local workflows. Hosted disposable mode and portable private snapshot interchange unverified |
| Million idle, 1k light developers, local shift | bench/idle.ts and bench/cost.ts | Model only. No production population or provider billing experiment |
| Account OAuth, device flow, scoped keys and cross-device tiers | Open | Anonymous bearer grants do not establish account ownership |
| Browser challenges and edge rules, principal metering | Open | Source limits cannot identify anonymous users across networks |
| Portable manifests, IndexedDB, bring-your-own storage and deployment CLI | Open | No arbitrary outbound destinations allowed |
| PR cost gates and independent review | test/cost.test.ts, test/idle.test.ts | Gates on deterministic operations, storage and model totals. Relay capacity, timing and independent review remain separate |

## Local preflight evidence

| Owner | Entry point | Coverage | Remaining dependency |
| --- | --- | --- | --- |
| Transport | infra/tcp/local.sh and dynamic.mjs | Passed PostgreSQL TLS, stock client, session resume, rollback, restart, direct TLS, live server-first listener, invalid config and budget recovery | Production latency and actual Droplet memory |
| Hosting | test/ceiling.test.ts and hosting.json | Checks Worker, storage, gateway identity, listener parity and limits | Provider tests and rollout belong to personal |
| Release | infra/tcp/check-gate.ts | PR and deployment order checked, negative workflow fixtures rejected | GitHub enforcement requires ruleset sync by operator |
| Capacity | bun run cost:simulate | Default million model $14.87. 10k daily changed revisits exceed upload capacity | Validate actual billable metadata and churn |
| Database | src/wire/connection.ts in the PostgreSQL package and test/sleep.test.ts | Web Crypto cancellation key survives wake | Hosted CodeQL recheck pending |
