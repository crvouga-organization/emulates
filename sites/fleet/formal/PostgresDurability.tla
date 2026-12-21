----------------------- MODULE PostgresDurability -----------------------
\* Models sites/fleet/src/postgres.ts + archive.ts durable writes, MBDJ append
\* hash chain, concurrent HTTP partition writes, warm-cold promotion, and DO
\* crash/eviction recovery.
\*
\* GREEN fixed protocol:
\*   - Uses bounded function pgChunks \in [1..4 -> 0..4] + pgLen \in 0..4 so both
\*     TLC and Apalache check cleanly.
\*   - durable.write() thaws warm-cold state before transactionSync and syncs
\*     previous/part/tail on idempotent hash match using nextPart().
\*   - archive.promote() clears verified cache only AFTER all blobs.write succeed.
\*   - durable.append() checks hasFleet() and cold state before appending.

EXTENDS Integers, FiniteSets

ChunkSlots == 1..4

VARIABLES
  \* @type: Bool;
  fleetExists,    \* SQLite fleet table exists
  \* @type: Str;
  pgCold,         \* "none" | "pending" | "cold"
  \* @type: Bool;
  archiveCached,  \* In-memory Archive.cached holds verified parts
  \* @type: Int -> Int;
  pgChunks,       \* Durable SQLite chunks for default/postgres (slot -> frame id)
  \* @type: Int;
  pgLen,          \* Number of live chunks in pgChunks (0..4)
  \* @type: Int;
  pgHash,         \* state.hashes["default/postgres"]
  \* @type: Int;
  pgSize,         \* state.sizes["default/postgres"]
  \* @type: Int;
  stripeVer,      \* Durable SQLite partition version for default/stripe
  \* @type: Int;
  stateStripeVer, \* state.sizes["default/stripe"]
  \* @type: Int;
  pgMemPrev,      \* postgres.ts local `previous` hash (0 = uninitialized)
  \* @type: Int;
  pgMemPart,      \* postgres.ts local `part` counter
  \* @type: Int;
  ackedVer,       \* Highest Postgres version acknowledged to client
  \* @type: Bool;
  cacheWipedCold, \* Ghost: state.cold="cold" while archiveCached=FALSE after failed promote
  \* @type: Bool;
  staleMemState   \* Ghost: idempotent write left pgMemPrev/pgMemPart stale

vars == <<fleetExists, pgCold, archiveCached, pgChunks, pgLen, pgHash, pgSize,
          stripeVer, stateStripeVer, pgMemPrev, pgMemPart, ackedVer,
          cacheWipedCold, staleMemState>>

TypeOK ==
  /\ fleetExists \in BOOLEAN
  /\ pgCold \in {"none", "pending", "cold"}
  /\ archiveCached \in BOOLEAN
  /\ pgChunks \in [ChunkSlots -> 0..4]
  /\ pgLen \in 0..4
  /\ pgHash \in 0..4
  /\ pgSize \in 0..4
  /\ stripeVer \in 0..3
  /\ stateStripeVer \in 0..3
  /\ pgMemPrev \in 0..4
  /\ pgMemPart \in 0..4
  /\ ackedVer \in 0..4
  /\ cacheWipedCold \in BOOLEAN
  /\ staleMemState \in BOOLEAN

Init ==
  /\ fleetExists = TRUE
  /\ pgCold = "none"
  /\ archiveCached = FALSE
  /\ pgChunks = [k \in ChunkSlots |-> IF k = 1 THEN 1 ELSE 0]
  /\ pgLen = 1
  /\ pgHash = 1
  /\ pgSize = 1
  /\ stripeVer = 1
  /\ stateStripeVer = 1
  /\ pgMemPrev = 0
  /\ pgMemPart = 0
  /\ ackedVer = 1
  /\ cacheWipedCold = FALSE
  /\ staleMemState = FALSE

\* Full checkpoint write matching existing hash (idempotent early return).
\* FIXED: syncs pgMemPrev = pgHash and pgMemPart = nextPart() (= pgLen).
WriteIdempotent ==
  /\ fleetExists
  /\ pgCold = "none"
  /\ pgHash > 0
  /\ pgMemPrev' = pgHash
  /\ pgMemPart' = pgLen
  /\ UNCHANGED <<fleetExists, pgCold, archiveCached, pgChunks, pgLen, pgHash, pgSize,
                 stripeVer, stateStripeVer, ackedVer, cacheWipedCold, staleMemState>>

\* Warm-cold freeze (verified archive cached).
FreezeToCold ==
  /\ fleetExists
  /\ pgCold = "none"
  /\ pgCold' = "cold"
  /\ archiveCached' = TRUE
  /\ pgMemPrev' = 0
  /\ pgMemPart' = 0
  /\ UNCHANGED <<fleetExists, pgChunks, pgLen, pgHash, pgSize, stripeVer, stateStripeVer,
                 ackedVer, cacheWipedCold, staleMemState>>

\* FIXED: archive.promote() leaves archiveCached intact if blobs.write throws/rolls back.
PromoteWriteFail ==
  /\ fleetExists
  /\ pgCold = "cold"
  /\ archiveCached
  /\ UNCHANGED vars

\* Thaw + promote succeeds atomically, writing fresh checkpoint and clearing cache afterward.
ThawAndPromoteOk ==
  /\ fleetExists
  /\ pgCold = "cold"
  /\ pgSize < 4
  /\ LET next == pgHash + 1
     IN /\ pgChunks' = [k \in ChunkSlots |-> IF k <= next THEN k ELSE 0]
        /\ pgLen' = next
        /\ pgHash' = next
        /\ pgSize' = next
        /\ pgMemPrev' = next
        /\ pgMemPart' = next
        /\ ackedVer' = next
        /\ pgCold' = "none"
        /\ archiveCached' = FALSE
  /\ UNCHANGED <<fleetExists, stripeVer, stateStripeVer, cacheWipedCold, staleMemState>>

\* Concurrent HTTP write to default/stripe merges into live fleet row.
HttpStripeWrite ==
  /\ fleetExists
  /\ stripeVer < 3
  /\ pgCold = "none"
  /\ stripeVer' = stripeVer + 1
  /\ stateStripeVer' = stateStripeVer + 1
  /\ UNCHANGED <<fleetExists, pgCold, archiveCached, pgChunks, pgLen, pgHash, pgSize,
                 pgMemPrev, pgMemPart, ackedVer, cacheWipedCold, staleMemState>>

\* Incremental append frame (only when fleet exists, not warm-cold, and hash matches previous).
AppendFrame ==
  /\ fleetExists
  /\ pgCold \in {"none", "pending"}
  /\ pgMemPart > 0
  /\ pgLen < 4
  /\ pgSize < 4
  /\ pgHash = pgMemPrev
  /\ LET next == pgHash + 1
         slot == pgLen + 1
     IN /\ pgChunks' = [pgChunks EXCEPT ![slot] = next]
        /\ pgLen' = slot
        /\ pgHash' = next
        /\ pgSize' = pgSize + 1
        /\ pgMemPrev' = next
        /\ pgMemPart' = pgMemPart + 1
        /\ ackedVer' = next
  /\ UNCHANGED <<fleetExists, pgCold, archiveCached, stripeVer, stateStripeVer,
                 cacheWipedCold, staleMemState>>

\* Cold append returns false and triggers full checkpoint write (ThawAndPromoteOk).
ColdAppendFallback ==
  /\ fleetExists
  /\ pgCold = "cold"
  /\ UNCHANGED vars

\* Full checkpoint write updating Postgres image (preserves Stripe partition).
WriteFull ==
  /\ fleetExists
  /\ pgCold = "none"
  /\ pgSize < 4
  /\ LET next == pgHash + 1
     IN /\ pgChunks' = [k \in ChunkSlots |-> IF k <= next THEN k ELSE 0]
        /\ pgLen' = next
        /\ pgHash' = next
        /\ pgSize' = next
        /\ pgMemPrev' = next
        /\ pgMemPart' = next
        /\ ackedVer' = next
  /\ UNCHANGED <<fleetExists, pgCold, archiveCached, stripeVer, stateStripeVer,
                 cacheWipedCold, staleMemState>>

\* DO crash/eviction wipes in-memory cache and local append cursors; SQLite endures.
CrashAndRecover ==
  /\ pgMemPrev' = 0
  /\ pgMemPart' = 0
  /\ archiveCached' = FALSE
  /\ UNCHANGED <<fleetExists, pgCold, pgChunks, pgLen, pgHash, pgSize,
                 stripeVer, stateStripeVer, ackedVer, cacheWipedCold, staleMemState>>

Stutter == UNCHANGED vars

Next ==
  \/ WriteIdempotent
  \/ FreezeToCold
  \/ PromoteWriteFail
  \/ ThawAndPromoteOk
  \/ HttpStripeWrite
  \/ AppendFrame
  \/ ColdAppendFallback
  \/ WriteFull
  \/ CrashAndRecover
  \/ Stutter

Spec == Init /\ [][Next]_vars

DurableBeforeAck == ackedVer <= pgSize

HashChainIntegrity ==
  (fleetExists /\ pgCold # "cold") => (pgHash = pgLen /\ pgSize = pgLen)

NoCrossPartitionClobber == stripeVer = stateStripeVer

ChunkLayoutConsistency ==
  pgMemPart > 0 => (pgMemPart = pgLen /\ pgMemPrev = pgHash)

NoWipedColdCache == ~cacheWipedCold

NoStaleWriteState == ~staleMemState
=============================================================================
