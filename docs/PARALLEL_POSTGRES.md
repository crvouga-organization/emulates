# Isolate PostgreSQL data across parallel test workers

Two workers can both create a row with the same unique email when they each have a private database. A shared database turns that fixture into a race. A global cleanup step can also erase another worker’s data mid-test.

## Give each worker its own connection

For an in-process test, create an independent PostgreSQL emulator per worker. An app using an ordinary PostgreSQL client can instead connect through the emulator’s wire server. The in-process SQL API differs from a network client.

When using a fleet, declare one PostgreSQL namespace per worker. Read each worker’s connection details from `services.postgres.namespaces.endpoints[namespace]` and set up its connection pool before running migrations. An HTTP namespace header alone cannot select a database on an existing PostgreSQL connection.

## Verify isolation before migrating the suite

Run this fixture in each worker against its own endpoint.

```sql
CREATE TABLE isolation_probe (email text PRIMARY KEY);
INSERT INTO isolation_probe VALUES ('test@example.invalid');
SELECT count(*) FROM isolation_probe;
```

Both inserts should succeed and each count should be one. Reset the first namespace through the controller, then repeat the count in the second. If the second table disappears, inspect endpoint selection and pool reuse before enabling parallelism.

Compare your migrations and queries with the [PostgreSQL coverage notes](https://github.com/crvouga-organization/mockingbird/blob/main/packages/service/postgres/README.md). Keep real PostgreSQL tests for required behavior the emulator lacks.

[Fleet configuration and lifecycle](https://mockingbird.codes/docs/fleets)

## Measure the cost of a fresh database

Run `bun scripts/awareness/benchmark.ts --docker` from a built checkout. The
[benchmark](https://github.com/crvouga-organization/mockingbird/tree/main/scripts/awareness/benchmarks)
opens a fresh database, creates a table and then checks 50 insert, update and read cycles.

These are medians from [one recorded run](https://github.com/crvouga-organization/mockingbird/blob/main/scripts/awareness/benchmarks/compose-sample.json)
on Linux with Bun 1.4.0 and an AMD Ryzen 9 9955HX. Each engine ran five trials after one warmup.

| Engine | Fresh database and table | 150 SQL statements |
| --- | ---: | ---: |
| Mockingbird | 0.26 ms | 4.13 ms |
| PGlite 0.5.8 | 580.71 ms | 14.86 ms |
| PostgreSQL 18.7 via Docker Compose | 1,183.88 ms | 4.11 ms |

Most of the difference came from setup. Once PostgreSQL was running, this query workload
took about the same time as Mockingbird. A suite that reuses a container pays startup once.

Docker setup includes Compose, database initialization, readiness checks and a connection.
PostgreSQL used a Unix socket and tmpfs. The other two engines ran in process. Timings exclude
imports, image downloads, teardown and browser startup. Measure your own suite before estimating CI savings.
