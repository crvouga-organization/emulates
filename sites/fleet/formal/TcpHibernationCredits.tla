----------------------- MODULE TcpHibernationCredits -----------------------
\* Models TcpSessions multi-socket WebSocket hibernation, credit conservation,
\* sibling wakes, schedule() renewal, close() generation fencing, UTC day rollover,
\* and DO eviction.
\*
\* GREEN fixed protocol:
\*   - idle() calls clearSavedCredits() before writing saved.credit > 0 so at most
\*     one socket attachment carries credit across eviction.
\*   - initCredit from a second concurrent socket is added cleanly rather than wiped.
\*   - close() increments generation and clears paidUntil/credit/creditDay/hasLiveClock.
\*   - message() fences server installation against generation so stale opens never stick.
\*   - Day rollover expires carried credits without double-spending.

EXTENDS Integers, FiniteSets

Sockets == {"s1", "s2"}
MaxReserved == 6

VARIABLES
  \* @type: Str -> Str;
  sockState,      \* "closed" | "connected" | "active" | "parked"
  \* @type: Str -> Int;
  savedCredit,    \* Attachment saved.credit (persists across DO eviction)
  \* @type: Str -> Int;
  savedDay,       \* Attachment saved.day
  \* @type: Str -> Int;
  initCredit,     \* Attachment metadata.credit from admitTcp
  \* @type: Str -> Int;
  initDay,        \* Attachment metadata.creditDay
  \* @type: Int;
  paidUntil,      \* In-memory live clock deadline (0 = none)
  \* @type: Int;
  credit,         \* In-memory unspent credit slice
  \* @type: Int;
  creditDay,      \* Day of in-memory credit
  \* @type: Bool;
  hasLiveClock,   \* Isolate owns live clock
  \* @type: Int;
  now,            \* Discrete clock (ticks of 1)
  \* @type: Int;
  day,            \* Discrete UTC day (0 or 1)
  \* @type: Int;
  totalReserved,  \* Total credit units reserved from Budget
  \* @type: Int;
  totalSpent,     \* Total CPU/time units actually spent
  \* @type: Int;
  generation,     \* Incremented on close()
  \* @type: Int;
  openGen,        \* Generation captured when service.open() began (-1 if none)
  \* @type: Bool;
  zombieServer,   \* Ghost flag: stale-generation server installed after close()
  \* @type: Bool;
  unbudgetedMsg,  \* Ghost flag: message dispatched without valid paidUntil
  \* @type: Str;
  inOpen          \* "" or socket currently awaiting service.open()

vars == <<sockState, savedCredit, savedDay, initCredit, initDay, paidUntil, credit,
          creditDay, hasLiveClock, now, day, totalReserved, totalSpent,
          generation, openGen, zombieServer, unbudgetedMsg, inOpen>>

TypeOK ==
  /\ sockState \in [Sockets -> {"closed", "connected", "active", "parked"}]
  /\ savedCredit \in [Sockets -> 0..MaxReserved]
  /\ savedDay \in [Sockets -> -1..1]
  /\ initCredit \in [Sockets -> 0..1]
  /\ initDay \in [Sockets -> -1..1]
  /\ paidUntil \in 0..(now + MaxReserved + 2)
  /\ credit \in 0..MaxReserved
  /\ creditDay \in -1..1
  /\ hasLiveClock \in BOOLEAN
  /\ now \in 0..3
  /\ day \in 0..1
  /\ totalReserved \in 0..MaxReserved
  /\ totalSpent \in 0..MaxReserved
  /\ generation \in 0..2
  /\ openGen \in -1..2
  /\ zombieServer \in BOOLEAN
  /\ unbudgetedMsg \in BOOLEAN
  /\ inOpen \in {"", "s1", "s2"}

Init ==
  /\ sockState = [s \in Sockets |-> "closed"]
  /\ savedCredit = [s \in Sockets |-> 0]
  /\ savedDay = [s \in Sockets |-> -1]
  /\ initCredit = [s \in Sockets |-> 0]
  /\ initDay = [s \in Sockets |-> -1]
  /\ paidUntil = 0
  /\ credit = 0
  /\ creditDay = -1
  /\ hasLiveClock = FALSE
  /\ now = 0
  /\ day = 0
  /\ totalReserved = 0
  /\ totalSpent = 0
  /\ generation = 0
  /\ openGen = -1
  /\ zombieServer = FALSE
  /\ unbudgetedMsg = FALSE
  /\ inOpen = ""

AnyActive == \E s \in Sockets : sockState[s] = "active"

\* Connect a socket with 1 unit of initial credit reserved from Budget.
Connect(s) ==
  /\ sockState[s] = "closed"
  /\ totalReserved + 1 <= MaxReserved
  /\ sockState' = [sockState EXCEPT ![s] = "connected"]
  /\ initCredit' = [initCredit EXCEPT ![s] = 1]
  /\ initDay' = [initDay EXCEPT ![s] = day]
  /\ totalReserved' = totalReserved + 1
  /\ UNCHANGED <<savedCredit, savedDay, paidUntil, credit, creditDay, hasLiveClock,
                 now, day, totalSpent, generation, openGen, zombieServer, unbudgetedMsg, inOpen>>

\* Socket sends a message; consumes carryCredit once if no live clock, adds initCredit cleanly,
\* runs cover(), pays 1 CPU unit, and clears attachment credits.
Message(s) ==
  /\ sockState[s] \in {"connected", "parked"}
  /\ inOpen = ""
  /\ LET carry == IF savedCredit[s] > 0 /\ savedDay[s] = day THEN savedCredit[s] ELSE 0
         initC == IF initCredit[s] > 0 /\ initDay[s] = day THEN initCredit[s] ELSE 0
         c1 == IF carry > 0 /\ ~hasLiveClock /\ paidUntil <= now THEN carry ELSE credit
         d1 == IF carry > 0 /\ ~hasLiveClock /\ paidUntil <= now THEN day ELSE creditDay
         h1 == IF carry > 0 /\ ~hasLiveClock /\ paidUntil <= now THEN TRUE ELSE hasLiveClock
         \* Apply per-connection initCredit cleanly without discarding second socket's credit.
         pA == IF initC > 0 /\ paidUntil > now /\ d1 = day THEN paidUntil + initC ELSE paidUntil
         cA == IF initC > 0 /\ ~(paidUntil > now /\ d1 = day)
               THEN IF d1 = day THEN c1 + initC ELSE initC
               ELSE c1
         dA == IF initC > 0 /\ ~(paidUntil > now /\ d1 = day) THEN day ELSE d1
         hA == h1 \/ initC > 0
         \* cover() promotes credit to paidUntil when same day.
         pB == IF pA > now THEN pA
               ELSE IF dA = day /\ cA > 0 THEN now + cA
               ELSE 0
         cB == IF pA > now THEN cA
               ELSE IF dA = day /\ cA > 0 THEN 0
               ELSE 0
         needReserve == pB <= now
         resAdd == IF needReserve THEN 2 ELSE 0
         pC == IF needReserve THEN now + 2 ELSE pB
     IN /\ totalReserved + resAdd <= MaxReserved
        /\ paidUntil' = pC - 1
        /\ credit' = cB
        /\ creditDay' = IF needReserve THEN day ELSE dA
        /\ hasLiveClock' = TRUE
        /\ totalReserved' = totalReserved + resAdd
        /\ totalSpent' = totalSpent + 1
        /\ savedCredit' = [x \in Sockets |-> 0]
        /\ initCredit' = [initCredit EXCEPT ![s] = 0]
        /\ initDay' = [initDay EXCEPT ![s] = -1]
        /\ sockState' = [sockState EXCEPT ![s] = "active"]
        /\ unbudgetedMsg' = (unbudgetedMsg \/ pC <= now)
  /\ UNCHANGED <<savedDay, now, day, generation, openGen, zombieServer, inOpen>>

\* FIXED idle(): clears all sibling savedCredit BEFORE writing socket's saved.credit > 0.
Idle(s) ==
  /\ sockState[s] = "active"
  /\ LET otherActive == \E o \in Sockets : o # s /\ sockState[o] = "active"
         rem == IF ~otherActive /\ creditDay = day
                THEN IF paidUntil > now THEN paidUntil - now ELSE credit
                ELSE 0
     IN /\ IF rem > 0
           THEN savedCredit' = [x \in Sockets |-> IF x = s THEN rem ELSE 0]
           ELSE savedCredit' = [savedCredit EXCEPT ![s] = 0]
        /\ savedDay' = [savedDay EXCEPT ![s] = creditDay]
        /\ sockState' = [sockState EXCEPT ![s] = "parked"]
        /\ IF otherActive
           THEN UNCHANGED <<paidUntil, credit>>
           ELSE /\ credit' = IF paidUntil > now THEN paidUntil - now ELSE credit
                /\ paidUntil' = 0
  /\ UNCHANGED <<initCredit, initDay, creditDay, hasLiveClock, now, day, totalReserved,
                 totalSpent, generation, openGen, zombieServer, unbudgetedMsg, inOpen>>

\* Time advances by 1 tick (never exceeding Max clock), or UTC day rolls over.
Tick ==
  /\ now < 3
  /\ ~AnyActive
  /\ inOpen = ""
  /\ now' = now + 1
  /\ UNCHANGED <<sockState, savedCredit, savedDay, initCredit, initDay, paidUntil, credit,
                 creditDay, hasLiveClock, day, totalReserved, totalSpent,
                 generation, openGen, zombieServer, unbudgetedMsg, inOpen>>

RollDay ==
  /\ day = 0
  /\ ~AnyActive
  /\ inOpen = ""
  /\ day' = 1
  /\ UNCHANGED <<sockState, savedCredit, savedDay, initCredit, initDay, paidUntil, credit,
                 creditDay, hasLiveClock, now, totalReserved, totalSpent,
                 generation, openGen, zombieServer, unbudgetedMsg, inOpen>>

\* DO eviction wipes all in-memory fields while preserving WebSocket attachments.
Evict ==
  /\ ~AnyActive
  /\ inOpen = ""
  /\ paidUntil' = 0
  /\ credit' = 0
  /\ creditDay' = -1
  /\ hasLiveClock' = FALSE
  /\ UNCHANGED <<sockState, savedCredit, savedDay, initCredit, initDay, now, day,
                 totalReserved, totalSpent, generation, openGen, zombieServer, unbudgetedMsg, inOpen>>

\* Start async service.open() capturing current generation.
StartOpen(s) ==
  /\ inOpen = ""
  /\ sockState[s] \in {"connected", "parked"}
  /\ inOpen' = s
  /\ openGen' = generation
  /\ UNCHANGED <<sockState, savedCredit, savedDay, initCredit, initDay, paidUntil, credit,
                 creditDay, hasLiveClock, now, day, totalReserved, totalSpent,
                 generation, zombieServer, unbudgetedMsg>>

\* FIXED close(): increments generation and clears live clock/credit state.
Close ==
  /\ generation < 2
  /\ generation' = generation + 1
  /\ paidUntil' = 0
  /\ credit' = 0
  /\ creditDay' = -1
  /\ hasLiveClock' = FALSE
  /\ sockState' = [s \in Sockets |-> "closed"]
  /\ savedCredit' = [s \in Sockets |-> 0]
  /\ initCredit' = [s \in Sockets |-> 0]
  /\ initDay' = [s \in Sockets |-> -1]
  /\ UNCHANGED <<savedDay, now, day, totalReserved, totalSpent, openGen,
                 zombieServer, unbudgetedMsg, inOpen>>

\* FIXED FinishOpen: checks generation = openGen before installing server.
FinishOpen ==
  /\ inOpen # ""
  /\ IF openGen = generation /\ sockState[inOpen] = "closed"
     THEN zombieServer' = TRUE
     ELSE UNCHANGED zombieServer
  /\ inOpen' = ""
  /\ openGen' = -1
  /\ UNCHANGED <<sockState, savedCredit, savedDay, initCredit, initDay, paidUntil, credit,
                 creditDay, hasLiveClock, now, day, totalReserved, totalSpent,
                 generation, unbudgetedMsg>>

Stutter == UNCHANGED vars

Next ==
  \/ \E s \in Sockets : Connect(s) \/ Message(s) \/ Idle(s) \/ StartOpen(s)
  \/ Tick
  \/ RollDay
  \/ Evict
  \/ Close
  \/ FinishOpen
  \/ Stutter

Spec == Init /\ [][Next]_vars

CreditConservation == totalSpent <= totalReserved

SingleSavedCreditHolder ==
  Cardinality({s \in Sockets : savedCredit[s] > 0}) <= 1

NoUnbudgetedMessage == ~unbudgetedMsg

NoZombieServer == ~zombieServer

BoundedSockets ==
  Cardinality({s \in Sockets : sockState[s] # "closed"}) <= 2
=============================================================================
