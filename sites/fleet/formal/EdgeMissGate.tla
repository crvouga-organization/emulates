----------------------- MODULE EdgeMissGate -----------------------
\* Models unsigned HTTP/TCP probe reservation and anti-amplification in
\* sites/fleet/src/index.ts.
\*
\* GREEN fixed protocol:
\*   - beginHttp/beginTcp returns an owned probe handle (epoch) or undefined on hit bypass.
\*   - finishHttp/finishTcp/cancelHttp/cancelTcp only mutate a probe when the request's
\*     owned handle matches the live map entry for that id.
\*   - A confirmed "miss" sets probe.missed = TRUE so sibling "live" / "unknown" / cancel
\*     can never refund the token.
\*   - "unknown" only refunds when probe.holds = 0 /\ ~probe.missed /\ probe.token.
\*   - Both !probe and active-probe "live" paths guard on ~hasActive(misses, id).

EXTENDS Integers, FiniteSets

Ids == {"a", "b"}
Reqs == {"r1", "r2", "r3"}
Limit == 1

VARIABLES
  \* @type: Str -> Str;
  reqState,       \* "idle" | "inflight" | "done"
  \* @type: Str -> Str;
  reqId,          \* ID requested ("" if idle)
  \* @type: Str -> Int;
  reqEpoch,       \* Owned probe handle (0 = bypassed via hit cache)
  \* @type: Str -> Bool;
  probeActive,    \* Whether httpProbes[id] exists
  \* @type: Str -> Int;
  probeEpoch,     \* Monotonic epoch counter per id
  \* @type: Str -> Int;
  probeHolds,     \* httpProbes[id].holds
  \* @type: Str -> Bool;
  probeToken,     \* httpProbes[id].token
  \* @type: Str -> Bool;
  probeMissed,    \* httpProbes[id].missed
  \* @type: Str -> Bool;
  hitCached,      \* Whether httpHits[id] is active
  \* @type: Str -> Bool;
  missCached,     \* Whether httpMisses[id] is active
  \* @type: Int;
  tokensUsed,     \* Source's miss window counter (<= Limit)
  \* @type: Str -> Bool;
  confirmedMiss,  \* Ghost: id had a 404 from a probe cohort
  \* @type: Bool;
  hijackedProbe   \* Ghost: a non-owner decremented a newer probe

vars == <<reqState, reqId, reqEpoch, probeActive, probeEpoch,
          probeHolds, probeToken, probeMissed, hitCached, missCached,
          tokensUsed, confirmedMiss, hijackedProbe>>

TypeOK ==
  /\ reqState \in [Reqs -> {"idle", "inflight", "done"}]
  /\ reqId \in [Reqs -> {"", "a", "b"}]
  /\ reqEpoch \in [Reqs -> 0..3]
  /\ probeActive \in [Ids -> BOOLEAN]
  /\ probeEpoch \in [Ids -> 0..3]
  /\ probeHolds \in [Ids -> 0..3]
  /\ probeToken \in [Ids -> BOOLEAN]
  /\ probeMissed \in [Ids -> BOOLEAN]
  /\ hitCached \in [Ids -> BOOLEAN]
  /\ missCached \in [Ids -> BOOLEAN]
  /\ tokensUsed \in 0..Limit
  /\ confirmedMiss \in [Ids -> BOOLEAN]
  /\ hijackedProbe \in BOOLEAN

Init ==
  /\ reqState = [r \in Reqs |-> "idle"]
  /\ reqId = [r \in Reqs |-> ""]
  /\ reqEpoch = [r \in Reqs |-> 0]
  /\ probeActive = [i \in Ids |-> FALSE]
  /\ probeEpoch = [i \in Ids |-> 0]
  /\ probeHolds = [i \in Ids |-> 0]
  /\ probeToken = [i \in Ids |-> FALSE]
  /\ probeMissed = [i \in Ids |-> FALSE]
  /\ hitCached = [i \in Ids |-> FALSE]
  /\ missCached = [i \in Ids |-> FALSE]
  /\ tokensUsed = 0
  /\ confirmedMiss = [i \in Ids |-> FALSE]
  /\ hijackedProbe = FALSE

BeginReq(r, i) ==
  /\ reqState[r] = "idle"
  /\ ~missCached[i]
  /\ IF hitCached[i]
     THEN /\ reqState' = [reqState EXCEPT ![r] = "inflight"]
          /\ reqId' = [reqId EXCEPT ![r] = i]
          /\ reqEpoch' = [reqEpoch EXCEPT ![r] = 0]
          /\ UNCHANGED <<probeActive, probeEpoch, probeHolds, probeToken, probeMissed, tokensUsed>>
     ELSE IF probeActive[i]
     THEN /\ reqState' = [reqState EXCEPT ![r] = "inflight"]
          /\ reqId' = [reqId EXCEPT ![r] = i]
          /\ reqEpoch' = [reqEpoch EXCEPT ![r] = probeEpoch[i]]
          /\ probeHolds' = [probeHolds EXCEPT ![i] = probeHolds[i] + 1]
          /\ UNCHANGED <<probeActive, probeEpoch, probeToken, probeMissed, tokensUsed>>
     ELSE /\ tokensUsed < Limit
          /\ probeEpoch[i] < 3
          /\ reqState' = [reqState EXCEPT ![r] = "inflight"]
          /\ reqId' = [reqId EXCEPT ![r] = i]
          /\ reqEpoch' = [reqEpoch EXCEPT ![r] = probeEpoch[i] + 1]
          /\ probeActive' = [probeActive EXCEPT ![i] = TRUE]
          /\ probeEpoch' = [probeEpoch EXCEPT ![i] = probeEpoch[i] + 1]
          /\ probeHolds' = [probeHolds EXCEPT ![i] = 1]
          /\ probeToken' = [probeToken EXCEPT ![i] = TRUE]
          /\ probeMissed' = [probeMissed EXCEPT ![i] = FALSE]
          /\ tokensUsed' = tokensUsed + 1
  /\ UNCHANGED <<hitCached, missCached, confirmedMiss, hijackedProbe>>

ExpireHit(i) ==
  /\ hitCached[i]
  /\ hitCached' = [hitCached EXCEPT ![i] = FALSE]
  /\ UNCHANGED <<reqState, reqId, reqEpoch, probeActive, probeEpoch,
                 probeHolds, probeToken, probeMissed, missCached, tokensUsed,
                 confirmedMiss, hijackedProbe>>

FinishReq(r, outcome) ==
  /\ reqState[r] = "inflight"
  /\ LET i == reqId[r]
         owns == probeActive[i] /\ reqEpoch[r] > 0 /\ reqEpoch[r] = probeEpoch[i]
     IN /\ reqState' = [reqState EXCEPT ![r] = "done"]
        /\ reqEpoch' = [reqEpoch EXCEPT ![r] = 0]
        /\ IF ~owns
           THEN /\ IF outcome = "miss"
                   THEN /\ hitCached' = [hitCached EXCEPT ![i] = FALSE]
                        /\ missCached' = [missCached EXCEPT ![i] = TRUE]
                        \* Bypassed via an active hit cache (fleet was previously live, then deleted).
                        /\ UNCHANGED confirmedMiss
                   ELSE IF outcome = "live" /\ ~missCached[i]
                   THEN /\ hitCached' = [hitCached EXCEPT ![i] = TRUE]
                        /\ UNCHANGED <<missCached, confirmedMiss>>
                   ELSE UNCHANGED <<hitCached, missCached, confirmedMiss>>
                /\ UNCHANGED <<probeActive, probeHolds, probeToken, probeMissed, tokensUsed, hijackedProbe>>
           ELSE /\ LET nextHolds == probeHolds[i] - 1
                   IN /\ probeHolds' = [probeHolds EXCEPT ![i] = nextHolds]
                      /\ IF nextHolds <= 0
                         THEN probeActive' = [probeActive EXCEPT ![i] = FALSE]
                         ELSE UNCHANGED probeActive
                      /\ IF outcome = "miss"
                         THEN /\ hitCached' = [hitCached EXCEPT ![i] = FALSE]
                              /\ missCached' = [missCached EXCEPT ![i] = TRUE]
                              /\ confirmedMiss' = [confirmedMiss EXCEPT ![i] = TRUE]
                              /\ probeMissed' = [probeMissed EXCEPT ![i] = TRUE]
                              /\ probeToken' = [probeToken EXCEPT ![i] = FALSE]
                              /\ UNCHANGED tokensUsed
                         ELSE IF outcome = "live"
                         THEN /\ IF ~probeMissed[i] /\ ~missCached[i]
                                 THEN hitCached' = [hitCached EXCEPT ![i] = TRUE]
                                 ELSE UNCHANGED hitCached
                              /\ IF nextHolds <= 0 /\ ~probeMissed[i] /\ probeToken[i]
                                 THEN /\ tokensUsed' = tokensUsed - 1
                                      /\ probeToken' = [probeToken EXCEPT ![i] = FALSE]
                                 ELSE UNCHANGED <<tokensUsed, probeToken>>
                              /\ UNCHANGED <<missCached, confirmedMiss, probeMissed>>
                         ELSE \* "unknown" (5xx): refund only when last holder finishes and no miss occurred
                              /\ IF nextHolds <= 0 /\ ~probeMissed[i] /\ probeToken[i]
                                 THEN /\ tokensUsed' = tokensUsed - 1
                                      /\ probeToken' = [probeToken EXCEPT ![i] = FALSE]
                                 ELSE UNCHANGED <<tokensUsed, probeToken>>
                              /\ UNCHANGED <<hitCached, missCached, confirmedMiss, probeMissed>>
                /\ UNCHANGED hijackedProbe
  /\ UNCHANGED <<reqId, probeEpoch>>

CancelReq(r) ==
  /\ reqState[r] = "inflight"
  /\ LET i == reqId[r]
         owns == probeActive[i] /\ reqEpoch[r] > 0 /\ reqEpoch[r] = probeEpoch[i]
     IN /\ reqState' = [reqState EXCEPT ![r] = "done"]
        /\ reqEpoch' = [reqEpoch EXCEPT ![r] = 0]
        /\ IF owns
           THEN LET nextHolds == probeHolds[i] - 1
                IN /\ probeHolds' = [probeHolds EXCEPT ![i] = nextHolds]
                   /\ IF nextHolds <= 0
                      THEN /\ probeActive' = [probeActive EXCEPT ![i] = FALSE]
                           /\ IF ~probeMissed[i] /\ probeToken[i]
                              THEN /\ tokensUsed' = tokensUsed - 1
                                   /\ probeToken' = [probeToken EXCEPT ![i] = FALSE]
                              ELSE UNCHANGED <<tokensUsed, probeToken>>
                      ELSE UNCHANGED <<probeActive, tokensUsed, probeToken>>
           ELSE UNCHANGED <<probeActive, probeHolds, probeToken, tokensUsed>>
  /\ UNCHANGED <<reqId, probeEpoch, probeMissed, hitCached, missCached, confirmedMiss, hijackedProbe>>

Stutter == UNCHANGED vars

Next ==
  \/ \E r \in Reqs, i \in Ids : BeginReq(r, i)
  \/ \E i \in Ids : ExpireHit(i)
  \/ \E r \in Reqs, o \in {"miss", "live", "unknown"} : FinishReq(r, o)
  \/ \E r \in Reqs : CancelReq(r)
  \/ Stutter

Spec == Init /\ [][Next]_vars

NoBurstAmplification ==
  Cardinality({i \in Ids : confirmedMiss[i]}) +
    Cardinality({i \in Ids : probeActive[i] /\ ~probeMissed[i]}) <= Limit

ConfirmedMissRetainsToken ==
  \A i \in Ids : (probeActive[i] /\ probeMissed[i]) => ~probeToken[i]

ExactProbeHoldCount ==
  \A i \in Ids :
    probeActive[i] =>
      probeHolds[i] = Cardinality({r \in Reqs : reqState[r] = "inflight" /\ reqId[r] = i /\ reqEpoch[r] = probeEpoch[i]})

NoProbeHijack == ~hijackedProbe

NoHitMissContradiction ==
  \A i \in Ids : ~(hitCached[i] /\ missCached[i])
=============================================================================
