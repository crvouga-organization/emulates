----------------------- MODULE FleetArchiveLifecycle -----------------------
\* Models the hosted Fleet cold-archive / deep-sleep / wake / reset / delete
\* state machine sharing one Budget shard across two fleets.
\*
\* GREEN fixed protocol:
\*   - Budget maintains r2_ops (op -> applied/reverted + signed delta).
\*   - freeze() persists cold="pending", r2Op, r2Pending and syncs BEFORE r2Account(op).
\*   - remove() and finishDeletion() revert r2Op first (clearing + syncing before erase),
\*     then persist r2EraseOp/retired.op and sync BEFORE erase(..., op).
\*   - Network timeouts may lose the response after Budget commits; retries replay the
\*     exact same op ID (idempotent) or issue r2Revert(op) (tombstoning if unseen).
\*
\* Random 128-bit op IDs are modeled as disjoint per-fleet op slots so both fleets
\* can exercise full freeze/wake/re-freeze/crash/delete interleavings on a shared
\* Budget shard without artificial cross-fleet op-ID permutation blowup.

EXTENDS Integers, FiniteSets

Fleets == {"f1", "f2"}
Sizes == {1, 2}

VARIABLES
  \* @type: Str -> Str;
  mode,           \* "hot" | "freeze_synced" | "freeze_accounted" | "freeze_put" |
                  \* "freeze_catch" | "freeze_reverted" | "cold" | "backing" | "deep" |
                  \* "retire_pending" | "retire_reverted" | "retire_erased" | "retired_clean"
  \* @type: Str -> Int;
  sqlR2Bytes,     \* Persisted state.r2Bytes (or retired.bytes)
  \* @type: Str -> Int;
  sqlR2Op,        \* Persisted state.r2Op / retired.revertOp (0 = none, 1 = active slot)
  \* @type: Str -> Int;
  sqlEraseOp,     \* Persisted state.r2EraseOp / retired.op (0 = none, 1 = active slot)
  \* @type: Str -> Int;
  pendR2Bytes,    \* In-memory compressed.byteLength (lost on crash)
  \* @type: Str -> Int;
  r2ObjBytes,     \* Actual R2 object size (0 = absent)
  \* @type: Str -> Bool;
  r2Verified,     \* Whether R2 object matches committed digest
  \* @type: Str -> Bool;
  hasLocal,       \* Whether DO SQLite holds local partitions
  \* @type: Str -> Bool;
  permanent,      \* Whether fleet has permanent retention (retentionDays = 0)
  \* @type: Str -> Bool;
  committed,      \* Whether fleet holds committed user data
  \* @type: Int;
  budgetR2,       \* Budget DO r2_usage.bytes
  \* @type: Str -> Str;
  fOpState,       \* Budget DO r2_ops entry for fleet's freeze op ("none"|"applied"|"reverted")
  \* @type: Str -> Int;
  fOpDelta,       \* Budget DO r2_ops signed delta for fleet's freeze op
  \* @type: Str -> Str;
  eOpState,       \* Budget DO r2_ops entry for fleet's erase op ("none"|"applied")
  \* @type: Str -> Int;
  eOpDelta,       \* Budget DO r2_ops signed delta for fleet's erase op
  \* @type: Str -> Int;
  freezeCount,    \* Bounded freeze attempts per fleet (covers freeze -> wake -> re-freeze)
  \* @type: Bool;
  r2Down          \* Transient R2/Budget outage flag

vars == <<mode, sqlR2Bytes, sqlR2Op, sqlEraseOp, pendR2Bytes, r2ObjBytes,
          r2Verified, hasLocal, permanent, committed,
          budgetR2, fOpState, fOpDelta, eOpState, eOpDelta, freezeCount, r2Down>>

TypeOK ==
  /\ mode \in [Fleets -> {
       "hot", "freeze_synced", "freeze_accounted", "freeze_put",
       "freeze_catch", "freeze_reverted", "cold", "backing", "deep",
       "retire_pending", "retire_reverted", "retire_erased", "retired_clean"
     }]
  /\ sqlR2Bytes \in [Fleets -> 0..2]
  /\ sqlR2Op \in [Fleets -> 0..1]
  /\ sqlEraseOp \in [Fleets -> 0..1]
  /\ pendR2Bytes \in [Fleets -> 0..2]
  /\ r2ObjBytes \in [Fleets -> 0..2]
  /\ r2Verified \in [Fleets -> BOOLEAN]
  /\ hasLocal \in [Fleets -> BOOLEAN]
  /\ permanent \in [Fleets -> BOOLEAN]
  /\ committed \in [Fleets -> BOOLEAN]
  /\ budgetR2 \in 0..6
  /\ fOpState \in [Fleets -> {"none", "applied", "reverted"}]
  /\ fOpDelta \in [Fleets -> -2..2]
  /\ eOpState \in [Fleets -> {"none", "applied"}]
  /\ eOpDelta \in [Fleets -> -2..2]
  /\ freezeCount \in [Fleets -> 0..2]
  /\ r2Down \in BOOLEAN

Init ==
  /\ mode = [f \in Fleets |-> "hot"]
  /\ sqlR2Bytes = [f \in Fleets |-> 0]
  /\ sqlR2Op = [f \in Fleets |-> 0]
  /\ sqlEraseOp = [f \in Fleets |-> 0]
  /\ pendR2Bytes = [f \in Fleets |-> 0]
  /\ r2ObjBytes = [f \in Fleets |-> 0]
  /\ r2Verified = [f \in Fleets |-> FALSE]
  /\ hasLocal = [f \in Fleets |-> TRUE]
  /\ permanent = [f \in Fleets |-> f = "f1"]
  /\ committed = [f \in Fleets |-> TRUE]
  /\ budgetR2 = 0
  /\ fOpState = [f \in Fleets |-> "none"]
  /\ fOpDelta = [f \in Fleets |-> 0]
  /\ eOpState = [f \in Fleets |-> "none"]
  /\ eOpDelta = [f \in Fleets |-> 0]
  /\ freezeCount = [f \in Fleets |-> 0]
  /\ r2Down = FALSE

SumR2 == r2ObjBytes["f1"] + r2ObjBytes["f2"]

SumCommittedR2 ==
  (IF mode["f1"] \in {"cold", "backing", "deep"} THEN r2ObjBytes["f1"] ELSE 0) +
  (IF mode["f2"] \in {"cold", "backing", "deep"} THEN r2ObjBytes["f2"] ELSE 0)

ToggleOutage ==
  /\ r2Down' = ~r2Down
  /\ UNCHANGED <<mode, sqlR2Bytes, sqlR2Op, sqlEraseOp, pendR2Bytes, r2ObjBytes,
                 r2Verified, hasLocal, permanent, committed,
                 budgetR2, fOpState, fOpDelta, eOpState, eOpDelta, freezeCount>>

\* Step 1 of freeze(): persist cold="pending", fresh r2Op, r2Pending and sync() BEFORE r2Account.
FreezeSyncPending(f, sz) ==
  /\ freezeCount[f] < 2
  /\ mode[f] \in {"hot", "backing"}
  /\ sqlR2Op[f] = 0
  /\ sqlEraseOp[f] = 0
  /\ committed[f]
  /\ sqlR2Op' = [sqlR2Op EXCEPT ![f] = 1]
  /\ fOpState' = [fOpState EXCEPT ![f] = "none"]
  /\ fOpDelta' = [fOpDelta EXCEPT ![f] = 0]
  /\ pendR2Bytes' = [pendR2Bytes EXCEPT ![f] = sz]
  /\ freezeCount' = [freezeCount EXCEPT ![f] = freezeCount[f] + 1]
  /\ mode' = [mode EXCEPT ![f] = "freeze_synced"]
  /\ UNCHANGED <<sqlR2Bytes, sqlEraseOp, r2ObjBytes, r2Verified, hasLocal,
                 permanent, committed, budgetR2, eOpState, eOpDelta, r2Down>>

\* Step 2 of freeze(): r2Account(sz, prev, true, op) commits on Budget (idempotent).
FreezeAccountOk(f) ==
  /\ mode[f] = "freeze_synced"
  /\ ~r2Down
  /\ LET prev == sqlR2Bytes[f]
         delta == pendR2Bytes[f] - prev
         next == IF budgetR2 + delta < 0 THEN 0 ELSE budgetR2 + delta
     IN IF fOpState[f] = "none"
        THEN /\ budgetR2' = next
             /\ fOpState' = [fOpState EXCEPT ![f] = "applied"]
             /\ fOpDelta' = [fOpDelta EXCEPT ![f] = next - budgetR2]
             /\ mode' = [mode EXCEPT ![f] = "freeze_accounted"]
        ELSE IF fOpState[f] = "applied"
        THEN /\ mode' = [mode EXCEPT ![f] = "freeze_accounted"]
             /\ UNCHANGED <<budgetR2, fOpState, fOpDelta>>
        ELSE \* tombstoned (409): enter catch/revert cleanup
             /\ mode' = [mode EXCEPT ![f] = "freeze_catch"]
             /\ UNCHANGED <<budgetR2, fOpState, fOpDelta>>
  /\ UNCHANGED <<sqlR2Bytes, sqlR2Op, sqlEraseOp, pendR2Bytes, r2ObjBytes,
                 r2Verified, hasLocal, permanent, committed,
                 eOpState, eOpDelta, freezeCount, r2Down>>

\* Timeout or denial during r2Account: caller may or may not have committed -> runs r2Revert(op).
FreezeAccountDeniedOrTimeout(f) ==
  /\ mode[f] = "freeze_synced"
  /\ ~r2Down
  /\ mode' = [mode EXCEPT ![f] = "freeze_catch"]
  /\ UNCHANGED <<sqlR2Bytes, sqlR2Op, sqlEraseOp, pendR2Bytes, r2ObjBytes,
                 r2Verified, hasLocal, permanent, committed,
                 budgetR2, fOpState, fOpDelta, eOpState, eOpDelta, freezeCount, r2Down>>

\* R2.put succeeds and verifies.
FreezePutOk(f) ==
  /\ mode[f] = "freeze_accounted"
  /\ ~r2Down
  /\ mode' = [mode EXCEPT ![f] = "freeze_put"]
  /\ r2ObjBytes' = [r2ObjBytes EXCEPT ![f] = pendR2Bytes[f]]
  /\ r2Verified' = [r2Verified EXCEPT ![f] = TRUE]
  /\ UNCHANGED <<sqlR2Bytes, sqlR2Op, sqlEraseOp, pendR2Bytes, hasLocal,
                 permanent, committed, budgetR2, fOpState, fOpDelta,
                 eOpState, eOpDelta, freezeCount, r2Down>>

\* R2.put fails -> enters catch block to revert r2Op.
FreezePutFail(f) ==
  /\ mode[f] = "freeze_accounted"
  /\ mode' = [mode EXCEPT ![f] = "freeze_catch"]
  /\ UNCHANGED <<sqlR2Bytes, sqlR2Op, sqlEraseOp, pendR2Bytes, r2ObjBytes,
                 r2Verified, hasLocal, permanent, committed,
                 budgetR2, fOpState, fOpDelta, eOpState, eOpDelta, freezeCount, r2Down>>

\* r2Revert(op) runs idempotently, tombstoning unseen ops or reversing applied delta.
FreezeRevert(f) ==
  /\ mode[f] = "freeze_catch"
  /\ sqlR2Op[f] = 1
  /\ ~r2Down
  /\ IF fOpState[f] = "none"
     THEN /\ fOpState' = [fOpState EXCEPT ![f] = "reverted"]
          /\ fOpDelta' = [fOpDelta EXCEPT ![f] = 0]
          /\ UNCHANGED budgetR2
     ELSE IF fOpState[f] = "applied"
     THEN /\ budgetR2' = IF budgetR2 - fOpDelta[f] < 0 THEN 0 ELSE budgetR2 - fOpDelta[f]
          /\ fOpState' = [fOpState EXCEPT ![f] = "reverted"]
          /\ UNCHANGED fOpDelta
     ELSE UNCHANGED <<budgetR2, fOpState, fOpDelta>>
  /\ mode' = [mode EXCEPT ![f] = "freeze_reverted"]
  /\ UNCHANGED <<sqlR2Bytes, sqlR2Op, sqlEraseOp, pendR2Bytes, r2ObjBytes,
                 r2Verified, hasLocal, permanent, committed,
                 eOpState, eOpDelta, freezeCount, r2Down>>

\* After r2Revert succeeds in catch/recovery, cold="pending" stays set so remove()
\* deletes any partially/fully written R2 object and reconciles prevR2 cleanly via r2EraseOp.
FreezeRevertCommit(f) ==
  /\ mode[f] = "freeze_reverted"
  /\ sqlR2Op' = [sqlR2Op EXCEPT ![f] = 0]
  /\ pendR2Bytes' = [pendR2Bytes EXCEPT ![f] = 0]
  /\ r2ObjBytes' = [r2ObjBytes EXCEPT ![f] = 0]
  /\ r2Verified' = [r2Verified EXCEPT ![f] = FALSE]
  /\ IF sqlR2Bytes[f] > 0
     THEN /\ sqlEraseOp' = [sqlEraseOp EXCEPT ![f] = 1]
          /\ eOpState' = [eOpState EXCEPT ![f] = "none"]
          /\ eOpDelta' = [eOpDelta EXCEPT ![f] = 0]
          /\ mode' = [mode EXCEPT ![f] = "freeze_catch"]
     ELSE /\ mode' = [mode EXCEPT ![f] = "hot"]
          /\ UNCHANGED <<sqlEraseOp, eOpState, eOpDelta>>
  /\ UNCHANGED <<sqlR2Bytes, hasLocal, committed, permanent,
                 budgetR2, fOpState, fOpDelta, freezeCount, r2Down>>

\* remove() erases prevR2 with the persisted r2EraseOp after r2Op has been cleared+synced.
FreezeRemoveErase(f) ==
  /\ mode[f] = "freeze_catch"
  /\ sqlR2Op[f] = 0
  /\ sqlEraseOp[f] = 1
  /\ ~r2Down
  /\ LET prev == sqlR2Bytes[f]
         next == IF budgetR2 - prev < 0 THEN 0 ELSE budgetR2 - prev
     IN IF eOpState[f] = "none"
        THEN /\ budgetR2' = next
             /\ eOpState' = [eOpState EXCEPT ![f] = "applied"]
             /\ eOpDelta' = [eOpDelta EXCEPT ![f] = next - budgetR2]
        ELSE UNCHANGED <<budgetR2, eOpState, eOpDelta>>
  /\ r2ObjBytes' = [r2ObjBytes EXCEPT ![f] = 0]
  /\ r2Verified' = [r2Verified EXCEPT ![f] = FALSE]
  /\ sqlR2Bytes' = [sqlR2Bytes EXCEPT ![f] = 0]
  /\ sqlEraseOp' = [sqlEraseOp EXCEPT ![f] = 0]
  /\ mode' = [mode EXCEPT ![f] = "hot"]
  /\ UNCHANGED <<sqlR2Op, pendR2Bytes, hasLocal, permanent, committed,
                 fOpState, fOpDelta, freezeCount, r2Down>>

\* Complete verified freeze -> commit r2Bytes, clear r2Op, evict local (or deep sleep).
FreezeFinish(f) ==
  /\ mode[f] = "freeze_put"
  /\ sqlR2Bytes' = [sqlR2Bytes EXCEPT ![f] = pendR2Bytes[f]]
  /\ sqlR2Op' = [sqlR2Op EXCEPT ![f] = 0]
  /\ pendR2Bytes' = [pendR2Bytes EXCEPT ![f] = 0]
  /\ hasLocal' = [hasLocal EXCEPT ![f] = FALSE]
  /\ mode' = [mode EXCEPT ![f] = IF permanent[f] THEN "deep" ELSE "cold"]
  /\ UNCHANGED <<sqlEraseOp, r2ObjBytes, r2Verified, permanent, committed,
                 budgetR2, fOpState, fOpDelta, eOpState, eOpDelta,
                 freezeCount, r2Down>>

\* Crash during freeze before finish (including between R2.put and save/evict).
CrashDuringFreeze(f) ==
  /\ mode[f] \in {"freeze_synced", "freeze_accounted", "freeze_put", "freeze_reverted"}
  /\ mode' = [mode EXCEPT ![f] = "freeze_catch"]
  /\ pendR2Bytes' = [pendR2Bytes EXCEPT ![f] = 0]
  /\ UNCHANGED <<sqlR2Bytes, sqlR2Op, sqlEraseOp, r2ObjBytes, r2Verified, hasLocal,
                 permanent, committed, budgetR2, fOpState, fOpDelta,
                 eOpState, eOpDelta, freezeCount, r2Down>>

\* Read-only wake from cold/deep keeps verified R2 backing while restoring local copy.
ReadWake(f) ==
  /\ mode[f] \in {"cold", "deep"}
  /\ ~r2Down
  /\ r2Verified[f]
  /\ mode' = [mode EXCEPT ![f] = "backing"]
  /\ hasLocal' = [hasLocal EXCEPT ![f] = TRUE]
  /\ UNCHANGED <<sqlR2Bytes, sqlR2Op, sqlEraseOp, pendR2Bytes, r2ObjBytes,
                 r2Verified, permanent, committed, budgetR2,
                 fOpState, fOpDelta, eOpState, eOpDelta, freezeCount, r2Down>>

\* Owner DELETE moves fleet to retired(pending, bytes, op=eraseOp, revertOp=sqlR2Op) and syncs.
OwnerDelete(f) ==
  /\ mode[f] \in {"hot", "cold", "backing", "deep", "freeze_synced", "freeze_accounted", "freeze_catch", "freeze_reverted"}
  /\ committed' = [committed EXCEPT ![f] = FALSE]
  /\ hasLocal' = [hasLocal EXCEPT ![f] = FALSE]
  /\ pendR2Bytes' = [pendR2Bytes EXCEPT ![f] = 0]
  /\ IF sqlR2Bytes[f] > 0 /\ sqlEraseOp[f] = 0
     THEN /\ sqlEraseOp' = [sqlEraseOp EXCEPT ![f] = 1]
          /\ eOpState' = [eOpState EXCEPT ![f] = "none"]
          /\ eOpDelta' = [eOpDelta EXCEPT ![f] = 0]
          /\ mode' = [mode EXCEPT ![f] = "retire_pending"]
     ELSE IF sqlR2Op[f] = 1 \/ sqlEraseOp[f] = 1
     THEN /\ mode' = [mode EXCEPT ![f] = "retire_pending"]
          /\ UNCHANGED <<sqlEraseOp, eOpState, eOpDelta>>
     ELSE /\ mode' = [mode EXCEPT ![f] = "retired_clean"]
          /\ UNCHANGED <<sqlEraseOp, eOpState, eOpDelta>>
  /\ UNCHANGED <<sqlR2Bytes, sqlR2Op, r2ObjBytes, r2Verified, permanent,
                 budgetR2, fOpState, fOpDelta, freezeCount, r2Down>>

\* finishDeletion step 1: revert pending r2Op (if any), then clear+sync revertOp.
FinishDeleteRevert(f) ==
  /\ mode[f] = "retire_pending"
  /\ sqlR2Op[f] = 1
  /\ ~r2Down
  /\ IF fOpState[f] = "none"
     THEN /\ fOpState' = [fOpState EXCEPT ![f] = "reverted"]
          /\ fOpDelta' = [fOpDelta EXCEPT ![f] = 0]
          /\ UNCHANGED budgetR2
     ELSE IF fOpState[f] = "applied"
     THEN /\ budgetR2' = IF budgetR2 - fOpDelta[f] < 0 THEN 0 ELSE budgetR2 - fOpDelta[f]
          /\ fOpState' = [fOpState EXCEPT ![f] = "reverted"]
          /\ UNCHANGED fOpDelta
     ELSE UNCHANGED <<budgetR2, fOpState, fOpDelta>>
  /\ sqlR2Op' = [sqlR2Op EXCEPT ![f] = 0]
  /\ mode' = [mode EXCEPT ![f] = "retire_reverted"]
  /\ UNCHANGED <<sqlR2Bytes, sqlEraseOp, pendR2Bytes, r2ObjBytes, r2Verified,
                 hasLocal, permanent, committed, eOpState, eOpDelta,
                 freezeCount, r2Down>>

\* finishDeletion step 2: erase R2 object + idempotent r2Account(0, sqlR2Bytes, false, eraseOp).
FinishDeleteErase(f) ==
  /\ mode[f] \in {"retire_pending", "retire_reverted"}
  /\ sqlR2Op[f] = 0
  /\ ~r2Down
  /\ LET prev == sqlR2Bytes[f]
         next == IF budgetR2 - prev < 0 THEN 0 ELSE budgetR2 - prev
     IN IF prev > 0 /\ eOpState[f] = "none"
        THEN /\ budgetR2' = next
             /\ eOpState' = [eOpState EXCEPT ![f] = "applied"]
             /\ eOpDelta' = [eOpDelta EXCEPT ![f] = next - budgetR2]
        ELSE UNCHANGED <<budgetR2, eOpState, eOpDelta>>
  /\ r2ObjBytes' = [r2ObjBytes EXCEPT ![f] = 0]
  /\ r2Verified' = [r2Verified EXCEPT ![f] = FALSE]
  /\ mode' = [mode EXCEPT ![f] = "retire_erased"]
  /\ UNCHANGED <<sqlR2Bytes, sqlR2Op, sqlEraseOp, pendR2Bytes, hasLocal,
                 permanent, committed, fOpState, fOpDelta, freezeCount, r2Down>>

\* Crash right after Budget committed erase, BEFORE UPDATE retired SET pending=0, bytes=0, op=NULL!
\* Retry reuses the EXACT same sqlEraseOp[f] -> Budget returns 204 idempotently!
CrashAfterErase(f) ==
  /\ mode[f] = "retire_erased"
  /\ mode' = [mode EXCEPT ![f] = "retire_reverted"]
  /\ UNCHANGED <<sqlR2Bytes, sqlR2Op, sqlEraseOp, pendR2Bytes, r2ObjBytes,
                 r2Verified, hasLocal, permanent, committed,
                 budgetR2, fOpState, fOpDelta, eOpState, eOpDelta, freezeCount, r2Down>>

\* finishDeletion step 3: UPDATE retired SET pending=0, bytes=0, op=NULL + sync + deleteAll.
FinishDeleteCommit(f) ==
  /\ mode[f] = "retire_erased"
  /\ sqlR2Bytes' = [sqlR2Bytes EXCEPT ![f] = 0]
  /\ sqlEraseOp' = [sqlEraseOp EXCEPT ![f] = 0]
  /\ mode' = [mode EXCEPT ![f] = "retired_clean"]
  /\ UNCHANGED <<sqlR2Op, pendR2Bytes, r2ObjBytes, r2Verified, hasLocal,
                 permanent, committed, budgetR2, fOpState, fOpDelta,
                 eOpState, eOpDelta, freezeCount, r2Down>>

Stutter == UNCHANGED vars

Next ==
  \/ ToggleOutage
  \/ \E f \in Fleets, sz \in Sizes : FreezeSyncPending(f, sz)
  \/ \E f \in Fleets :
       \/ FreezeAccountOk(f)
       \/ FreezeAccountDeniedOrTimeout(f)
       \/ FreezePutOk(f)
       \/ FreezePutFail(f)
       \/ FreezeRevert(f)
       \/ FreezeRevertCommit(f)
       \/ FreezeRemoveErase(f)
       \/ FreezeFinish(f)
       \/ CrashDuringFreeze(f)
       \/ ReadWake(f)
       \/ OwnerDelete(f)
       \/ FinishDeleteRevert(f)
       \/ FinishDeleteErase(f)
       \/ CrashAfterErase(f)
       \/ FinishDeleteCommit(f)
  \/ Stutter

Fairness ==
  /\ \A f \in Fleets : SF_vars(FinishDeleteRevert(f))
  /\ \A f \in Fleets : SF_vars(FinishDeleteErase(f))
  /\ \A f \in Fleets : SF_vars(FinishDeleteCommit(f))
  /\ WF_vars(r2Down /\ ToggleOutage)

Spec == Init /\ [][Next]_vars /\ Fairness

\* --- Safety Invariants ---
NoLostCommittedData ==
  \A f \in Fleets :
    committed[f] => (hasLocal[f] \/ (r2ObjBytes[f] > 0 /\ r2Verified[f]))

NoResurrection ==
  \A f \in Fleets :
    ~committed[f] =>
      (mode[f] \in {"retire_pending", "retire_reverted", "retire_erased", "retired_clean"} /\ ~hasLocal[f])

PermanentNeverExpires ==
  \A f \in Fleets : (permanent[f] /\ committed[f]) => mode[f] # "retired_clean"

R2AccountingNonNegative == budgetR2 >= 0

R2NeverUnderCountsLive == budgetR2 >= SumCommittedR2

Quiescent ==
  \A f \in Fleets : mode[f] \in {"hot", "cold", "backing", "deep", "retired_clean"}

R2AccountingExactWhenQuiescent ==
  Quiescent => (budgetR2 = SumR2 /\ sqlR2Op["f1"] = 0 /\ sqlR2Op["f2"] = 0)

BudgetMatchesSqlState ==
  \A f \in Fleets :
    mode[f] = "retired_clean" => (sqlR2Bytes[f] = 0 /\ sqlR2Op[f] = 0 /\ sqlEraseOp[f] = 0 /\ r2ObjBytes[f] = 0)

\* --- Temporal Liveness ---
EventualRetirementCleanup ==
  \A f \in Fleets :
    [](mode[f] \in {"retire_pending", "retire_reverted", "retire_erased"} => <>(mode[f] = "retired_clean"))
=============================================================================
