# postgres-mem Performance

## Environment

- CPU: host Darwin arm64 for local Bun benches; CI gate uses linux `ci-baseline.json`
- Memory: Bun `process.memoryUsage()`
- Runtime: Bun 1.4.0

```bash
bun run benchmark
bun run benchmark:ci
```

## Test isolation (`open` vs migrate)

Per-test databases should `snapshot()` a frozen template once and `open()` per case. `Snapshot.encode()` / `Snapshot.decode(bytes).open()` is for persistence and worker boot; cold `exec` of a schema dump is the migrate proxy. Warm `decode` of the **same** `Uint8Array` object is CoW after the first hydrate. CI-tier, 200 users + 800 items, Bun 1.4.0 darwin arm64:

| Spec | p50 | p95 | ops/sec |
| --- | --- | --- | --- |
| `isolation/cold-migrate` | 32 ms | 80 ms | 25 |
| `isolation/decode-open` (warm) | 7.5 µs | 0.34 ms | 15k |
| `isolation/snapshot-open` | 3.8 µs | 9.1 µs | 201k |

`Snapshot.open()` is the per-test path (thousands of times faster than migrate on this corpus). `pg_catalog` stays virtual (not in PGMM). JavaScript `registerFunction` impls are not in PGMM bytes — register on the seed DB, then `snapshot().open()`.

PGMM v2 intern + columnar cells: the `snapshot/export/1mb` corpus (1000 identical 1 KB TEXT payloads) encodes at ~14.5 KB and cold-hydrates in ~0.4 ms (was ~1 MB / 1.7 ms).

## Statement cache

Run `bun run build` then `node --expose-gc benchmarks/statement-cache.js` in this package.
On Linux x64 with Node 22.23.4, 10,000 alternating primary-key lookups returned a checksum
of 40,000 in every pass. The first pass includes runtime warmup. The warm figures are medians
of five passes with rotating order.

| Path | First pass (ms) | Warm (ms) |
| --- | ---: | ---: |
| `query`, default | 248.3 | 162.8 |
| `query`, 32 entries | 140.3 | 122.2 |
| Retained Statement | 108.5 | 126.6 |

Across 1,000 fresh forks the median open and first lookup took 14.34 µs and 21.83 µs
with caching off, then 13.10 µs and 19.05 µs sharing the warmed template cache.
Weak references to a closed fork and its bound bytes both cleared while the template
remained live. Timing and collection observations are machine-specific and do not gate tests.
