----------------------- MODULE WorkspaceMergeDurability -----------------------
\* Models concurrent BEGIN..COMMIT transactions merging via mergeWorkspace() /
\* refreshWorkspace() and TableData.inheritDurability() with MBDJ row-ID replay.
\*
\* GREEN fixed protocol:
\*   - refreshWorkspace() calls mergeWorkspace(..., trackDurability = FALSE).
\*   - inheritDurability() constructs a brand-new WeakMap (nextIds), never mutates
\*     source.durableIds, verifies surviving/removed rows exist, and assigns strictly
\*     fresh IDs starting at source.durableNextId for every added row.
\*   - Concurrent delete of a row removed by another transaction raises serialization
\*     failure (40001) instead of silently losing the update.

EXTENDS Integers, FiniteSets

Rows == {1, 2, 3}   \* Distinct row values (row 2 present initially)
MaxId == 6

VARIABLES
  \* @type: Set(Int);
  commRows,       \* Live rows in committed table
  \* @type: Int -> Int;
  commIds,        \* committed.durableIds (row -> id, 0 = untracked)
  \* @type: Int;
  commNextId,     \* committed.durableNextId
  \* @type: Int -> Int;
  journal,        \* committed.durableChanges (id -> row value, 0 = deleted, -1 = absent)
  \* @type: Int;
  tx1State,       \* 0 = idle, 1 = begun, 2 = mutated, 3 = refreshed, 4 = committed, 5 = aborted
  \* @type: Int;
  tx2State,       \* 0 = idle, 1 = begun, 2 = committed, 3 = aborted
  \* @type: Set(Int);
  tx1Base,        \* Snapshot rows seen by tx1
  \* @type: Set(Int);
  tx1Work,        \* Work rows of tx1
  \* @type: Set(Int);
  tx2Base,        \* Snapshot rows seen by tx2
  \* @type: Set(Int);
  tx2Work,        \* Work rows of tx2
  \* @type: Set(Int);
  tx1Removed,     \* Rows removed by tx1
  \* @type: Set(Int);
  tx2Removed,     \* Rows removed by tx2
  \* @type: Set(Int);
  committedAdds,  \* Ghost: rows inserted & committed (must remain unless explicitly deleted)
  \* @type: Set(Int);
  explicitDeletes,\* Ghost: rows deleted by a committed transaction
  \* @type: Bool;
  idCollision     \* Ghost: two distinct live rows share a durable ID

vars == <<commRows, commIds, commNextId, journal, tx1State, tx2State,
          tx1Base, tx1Work, tx2Base, tx2Work, tx1Removed, tx2Removed,
          committedAdds, explicitDeletes, idCollision>>

TypeOK ==
  /\ commRows \subseteq Rows
  /\ commIds \in [Rows -> 0..MaxId]
  /\ commNextId \in 1..(MaxId + 1)
  /\ journal \in [1..MaxId -> -1..3]
  /\ tx1State \in 0..5
  /\ tx2State \in 0..3
  /\ tx1Base \subseteq Rows
  /\ tx1Work \subseteq Rows
  /\ tx2Base \subseteq Rows
  /\ tx2Work \subseteq Rows
  /\ tx1Removed \subseteq Rows
  /\ tx2Removed \subseteq Rows
  /\ committedAdds \subseteq Rows
  /\ explicitDeletes \subseteq Rows
  /\ idCollision \in BOOLEAN

Init ==
  /\ commRows = {2}
  /\ commIds = [r \in Rows |-> IF r = 2 THEN 1 ELSE 0]
  /\ commNextId = 2
  /\ journal = [id \in 1..MaxId |-> IF id = 1 THEN 2 ELSE -1]
  /\ tx1State = 0
  /\ tx2State = 0
  /\ tx1Base = {}
  /\ tx1Work = {}
  /\ tx2Base = {}
  /\ tx2Work = {}
  /\ tx1Removed = {}
  /\ tx2Removed = {}
  /\ committedAdds = {2}
  /\ explicitDeletes = {}
  /\ idCollision = FALSE

Tx1Begin ==
  /\ tx1State = 0
  /\ tx1State' = 1
  /\ tx1Base' = commRows
  /\ tx1Work' = commRows
  /\ UNCHANGED <<commRows, commIds, commNextId, journal, tx2State,
                 tx2Base, tx2Work, tx1Removed, tx2Removed,
                 committedAdds, explicitDeletes, idCollision>>

Tx1Insert ==
  /\ tx1State = 1
  /\ 1 \notin tx1Work
  /\ tx1State' = 2
  /\ tx1Work' = tx1Work \cup {1}
  /\ UNCHANGED <<commRows, commIds, commNextId, journal, tx2State, tx1Base,
                 tx2Base, tx2Work, tx1Removed, tx2Removed,
                 committedAdds, explicitDeletes, idCollision>>

Tx1DeleteBase ==
  /\ tx1State = 1
  /\ 2 \in tx1Work
  /\ tx1State' = 2
  /\ tx1Work' = tx1Work \ {2}
  /\ tx1Removed' = {2}
  /\ UNCHANGED <<commRows, commIds, commNextId, journal, tx2State, tx1Base,
                 tx2Base, tx2Work, tx2Removed,
                 committedAdds, explicitDeletes, idCollision>>

\* FIXED refreshWorkspace(): trackDurability = FALSE, so commIds/commNextId/journal untouched.
Tx1Refresh ==
  /\ tx1State = 2
  /\ tx1Removed \subseteq commRows
  /\ tx1State' = 3
  /\ tx1Base' = commRows
  /\ tx1Work' = (commRows \ tx1Removed) \cup (tx1Work \ tx1Base)
  /\ UNCHANGED <<commRows, commIds, commNextId, journal, tx2State,
                 tx2Base, tx2Work, tx1Removed, tx2Removed,
                 committedAdds, explicitDeletes, idCollision>>

Tx1Rollback ==
  /\ tx1State \in {1, 2, 3}
  /\ tx1State' = 5
  /\ UNCHANGED <<commRows, commIds, commNextId, journal, tx2State, tx1Base, tx1Work,
                 tx2Base, tx2Work, tx1Removed, tx2Removed,
                 committedAdds, explicitDeletes, idCollision>>

Tx1Commit ==
  /\ tx1State \in {2, 3}
  /\ LET removed == tx1Base \ tx1Work
         added == tx1Work \ tx1Base
     IN IF ~(removed \subseteq commRows)
        THEN \* serializationFailure (40001)
             /\ tx1State' = 5
             /\ UNCHANGED <<commRows, commIds, commNextId, journal, committedAdds, explicitDeletes, idCollision>>
        ELSE /\ (added = {} \/ commNextId <= MaxId)
             /\ tx1State' = 4
             /\ commRows' = (commRows \ removed) \cup added
             /\ LET newId == IF added = {1} THEN commNextId ELSE 0
                IN /\ commIds' = [r \in Rows |->
                                    IF r \in added THEN newId
                                    ELSE IF r \in removed THEN 0
                                    ELSE commIds[r]]
                   /\ commNextId' = IF added = {1} THEN commNextId + 1 ELSE commNextId
                   /\ journal' = [k \in 1..MaxId |->
                                    IF added = {1} /\ k = newId THEN 1
                                    ELSE IF removed = {2} /\ k = commIds[2] THEN 0
                                    ELSE journal[k]]
                   /\ idCollision' = (idCollision \/ (added = {1} /\ (\E r \in (commRows \ removed) : commIds[r] = newId)))
             /\ committedAdds' = committedAdds \cup added
             /\ explicitDeletes' = explicitDeletes \cup removed
  /\ UNCHANGED <<tx2State, tx1Base, tx1Work, tx2Base, tx2Work, tx1Removed, tx2Removed>>

Tx2Begin ==
  /\ tx2State = 0
  /\ tx2State' = 1
  /\ tx2Base' = commRows
  /\ tx2Work' = commRows
  /\ UNCHANGED <<commRows, commIds, commNextId, journal, tx1State, tx1Base, tx1Work,
                 tx1Removed, tx2Removed, committedAdds, explicitDeletes, idCollision>>

Tx2CommitInsert ==
  /\ tx2State = 1
  /\ 3 \notin commRows
  /\ commNextId <= MaxId
  /\ tx2State' = 2
  /\ LET id3 == commNextId
     IN /\ commRows' = commRows \cup {3}
        /\ commIds' = [commIds EXCEPT ![3] = id3]
        /\ commNextId' = id3 + 1
        /\ journal' = [journal EXCEPT ![id3] = 3]
        /\ idCollision' = (idCollision \/ (\E r \in commRows : commIds[r] = id3))
        /\ committedAdds' = committedAdds \cup {3}
  /\ UNCHANGED <<tx1State, tx1Base, tx1Work, tx2Base, tx2Work, tx1Removed, tx2Removed, explicitDeletes>>

Tx2CommitDelete ==
  /\ tx2State = 1
  /\ 2 \in tx2Base
  /\ IF 2 \notin commRows
     THEN \* serializationFailure (40001)
          /\ tx2State' = 3
          /\ UNCHANGED <<commRows, commIds, commNextId, journal, explicitDeletes, idCollision>>
     ELSE /\ tx2State' = 2
          /\ commRows' = commRows \ {2}
          /\ commIds' = [commIds EXCEPT ![2] = 0]
          /\ journal' = [journal EXCEPT ![commIds[2]] = 0]
          /\ explicitDeletes' = explicitDeletes \cup {2}
          /\ UNCHANGED <<commNextId, idCollision>>
  /\ UNCHANGED <<tx1State, tx1Base, tx1Work, tx2Base, tx2Work, tx1Removed, tx2Removed, committedAdds>>

Stutter == UNCHANGED vars

Next ==
  \/ Tx1Begin \/ Tx1Insert \/ Tx1DeleteBase \/ Tx1Refresh \/ Tx1Rollback \/ Tx1Commit
  \/ Tx2Begin \/ Tx2CommitInsert \/ Tx2CommitDelete
  \/ Stutter

Spec == Init /\ [][Next]_vars

ReplayRows == {journal[id] : id \in {k \in 1..MaxId : journal[k] > 0}}

JournalReplayEquivalence == ReplayRows = commRows

UniqueDurableIds ==
  /\ ~idCollision
  /\ \A r \in commRows : commIds[r] > 0 /\ commIds[r] < commNextId
  /\ \A r1 \in commRows, r2 \in commRows : r1 # r2 => commIds[r1] # commIds[r2]

NoLostUpdates ==
  (committedAdds \ explicitDeletes) \subseteq commRows
=============================================================================
