# Hosted Fleet TLA+ Formal Specifications

These TLA+ specifications model the hosted fleet's stateful, concurrent, crash-recovery, and accounting protocols. Each spec is type-annotated for both **TLC** (exhaustive finite-state safety + temporal liveness) and **Apalache** (bounded symbolic SMT/Z3 checking).

Run all specs sequentially from the repo root:

```bash
bun run check:formal
# Fast TLC-only pass:
bun run check:formal -- --tlc-only
```

## Specs

| Spec | Production Modules | Key Guarantees | Bugs Caught & Fixed |
| --- | --- | --- | --- |
| [`FleetArchiveLifecycle.tla`](FleetArchiveLifecycle.tla) | `src/archive.ts`, `src/fleet.ts`, `src/budget.ts`, `src/meter.ts`, `src/state.ts` | `NoLostCommittedData`, `NoResurrection`, `PermanentNeverExpires`, `R2AccountingNonNegative`, `R2NeverUnderCountsLive`, `R2AccountingExactWhenQuiescent`, `BudgetMatchesSqlState`, `EventualRetirementCleanup` (liveness) | Pre-sync `r2Account()` leak on crash; double-decrement on crash/timeout during `erase()`/`finishDeletion()`; fixed with `Budget.r2_ops` idempotency + `r2Op`/`r2EraseOp`/`retired.revertOp`/`retired.op` and pre-RPC `storage.sync()` |
| [`TcpHibernationCredits.tla`](TcpHibernationCredits.tla) | `src/tcp.ts` | `CreditConservation`, `SingleSavedCreditHolder`, `NoUnbudgetedMessage`, `NoZombieServer`, `BoundedSockets` | Duplicate `saved.credit` across sibling sockets; sibling `idle()` pausing mid-wake; zombie `Server` installed after `close()`; discarded `initCredit` on second concurrent socket; orphaned live clock on `schedule()` renewal |
| [`EdgeMissGate.tla`](EdgeMissGate.tla) | `src/index.ts` | `NoBurstAmplification`, `ConfirmedMissRetainsToken`, `ExactProbeHoldCount`, `NoProbeHijack`, `NoHitMissContradiction` | Sibling `5xx` or `200` refunding miss token while another sibling returned `404`; `httpHits`/`tcpHits` bypass request decrementing a newer `Probe` after hit-cache expiry; missing `!hasActive(tcpMisses)` check on `!probe` live writes |
| [`PostgresDurability.tla`](PostgresDurability.tla) | `src/postgres.ts`, `src/archive.ts` | `DurableBeforeAck`, `HashChainIntegrity`, `NoCrossPartitionClobber`, `ChunkLayoutConsistency`, `NoWipedColdCache`, `NoStaleWriteState` | Idempotent `durable.write()` leaving `previous`/`part`/`tail` stale; `archive.promote()` clearing verified cache before `blobs.write()` succeeded; `durable.write()` missing `archive.thaw()` on warm-cold state; `durable.append()` missing `hasFleet()` and cold-state guards |

Regression tests reproducing every counterexample live in [`../test/formal-regressions.test.ts`](../test/formal-regressions.test.ts).
