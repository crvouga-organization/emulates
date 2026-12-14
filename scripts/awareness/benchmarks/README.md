# In-memory database benchmark

From a checkout with dependencies installed (`bun run setup`), run

```sh
bun scripts/awareness/benchmark.ts > benchmark.json
```

The command compares Mockingbird’s PostgreSQL emulator with PGlite, a WebAssembly build of
PostgreSQL. Both run in the same Bun process. Neither requires a server or credentials.

Each trial opens a new database and creates one table. It then inserts 50 distinct rows,
decrements each row’s stock immediately after insertion and reads it back by primary key.
The command fails if any read returns the wrong result. All 150 statements run sequentially
without an explicit transaction or prepared statement.

Each implementation gets one discarded warmup and five measured trials in alternating order.
Imports happen before timing begins. The timer includes opening a database and creating the
table in `startupMs`. The separate `workloadMs` timer covers all 150 statements and the checks.
Neither timer includes closing the database.

Standard output is one JSON document. `schemaVersion` is 1. `generatedAt`, `environment`,
`workload` and `limitations` describe the run. Each entry in `results` includes its `name`,
median `startupMs` and `workloadMs`, plus the individual timing pairs in `trials`.

Publish both timings, the commit, runtime and hardware together. This experiment measures a
small in-memory SQL workload. It cannot establish end-to-end test speed, feature equivalence,
durability or performance against a remote service. Re-run on an idle machine before citing
numbers from a shared CI runner.

## Local PostgreSQL with Docker Compose

On Linux with a local Docker daemon and Compose v2, include a third engine with

```sh
bun scripts/awareness/benchmark.ts --docker > benchmark-docker.json
```

The [sample run](compose-sample.json) used PostgreSQL 18.7. The [Compose file](compose.yaml)
pins the official Alpine image by digest. Docker may fetch it during the discarded warmup.
The workload never calls a hosted vendor. Each trial starts a fresh container with networking
disabled, no published port and a private Unix socket for the host's `pg` client. All database
files live on tmpfs. The script brings the project down after each trial, including on query
failure. A forced kill can interrupt cleanup.

Docker startup includes the Compose CLI, database initialization, readiness checks every 250 ms,
connecting the client and creating the table. The other engines run directly inside Bun.
The workload timer includes Unix socket transport only for Docker. Compare startup and
query timings separately. A suite that shares a running container pays startup only once.
