# PostgreSQL Engine TLA+ Formal Specifications

Run from the repo root:

```bash
bun run check:formal
# Fast TLC-only pass:
bun run check:formal -- --tlc-only
```

## Specs

| Spec | Production Modules | Key Guarantees | Bugs Caught & Fixed |
| --- | --- | --- | --- |
| [`WorkspaceMergeDurability.tla`](WorkspaceMergeDurability.tla) | `src/storage/database-state.ts`, `src/wire/workspace.ts` | `JournalReplayEquivalence`, `UniqueDurableIds`, `NoLostUpdates` | `refreshWorkspace()` calling `TableData.inheritDurability()`, mutating `committed.durableIds` with uncommitted rows at `source.durableNextId`; a concurrent commit reusing that ID silently overwrote rows in the MBDJ durability journal. Fixed by passing `trackDurability = false` in `refreshWorkspace()` and building a fresh `WeakMap` with strictly fresh IDs in `inheritDurability()`. |

Regression tests live in [`../tests/contract/workspace-durability.test.ts`](../tests/contract/workspace-durability.test.ts).
