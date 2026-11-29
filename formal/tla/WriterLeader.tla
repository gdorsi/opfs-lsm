---------------------------- MODULE WriterLeader ----------------------------
\* Issue #513: no writing SharedWorker. Each tab's dedicated Worker asks for
\* the exclusive Web Lock opfs-lsm-writer/<name>; its holder flushes,
\* compacts and sweeps under the existing ingest and reclaim locks. Tabs
\* can freeze, thaw and die (a dead tab's locks are released, its files stay).
EXTENDS Integers, FiniteSets

CONSTANTS Tabs, MaxSeq, MaxGen, MaxKill

None == "none"
RunIds == 1..MaxGen
Max(S) == CHOOSE x \in S : \A y \in S : y <= x

VARIABLES
  st,                  \* tab -> "live" | "frozen" | "dead"
  writer,              \* holder of opfs-lsm-writer/<name>
  ingestBy, reclaimBy, \* holder of the ingest lock / reclaim lock (exclusive)
  step,                \* leader's step: "idle" | "folding" | "sweeping"
  head, ingested, recorded, top,
  runsOf, cover, mfiles, disk,
  rpc, rwant, ropen, rheld, rretry,
  kills

vars == <<st, writer, ingestBy, reclaimBy, step, head, ingested, recorded, top,
          runsOf, cover, mfiles, disk, rpc, rwant, ropen, rheld, rretry, kills>>
store == <<head, ingested, recorded, top, runsOf, cover, mfiles, disk>>
tabs == <<rpc, rwant, ropen, rheld, rretry>>

Held == UNION {ropen[t] \cup rheld[t] : t \in Tabs}
Leader(t) == writer = t /\ st[t] = "live"

Init ==
  /\ st = [t \in Tabs |-> "live"] /\ writer = None
  /\ ingestBy = None /\ reclaimBy = None /\ step = "idle"
  /\ head = 0 /\ ingested = 0 /\ recorded = 0 /\ top = 0
  /\ runsOf = [g \in 0..MaxGen |-> {}] /\ cover = [x \in RunIds |-> {}]
  /\ mfiles = {0} /\ disk = {}
  /\ rpc = [t \in Tabs |-> "idle"] /\ rwant = [t \in Tabs |-> {}]
  /\ ropen = [t \in Tabs |-> {}] /\ rheld = [t \in Tabs |-> {}]
  /\ rretry = [t \in Tabs |-> FALSE] /\ kills = 0

\* Web Locks grants the free writer lock to a waiting tab, frozen or not.
Grant(t) == writer = None /\ st[t] /= "dead" /\ writer' = t
  /\ UNCHANGED <<st, ingestBy, reclaimBy, step, store, tabs, kills>>

TabAppend(t) == st[t] = "live" /\ head < MaxSeq /\ head' = head + 1
  /\ UNCHANGED <<st, writer, ingestBy, reclaimBy, step, ingested, recorded, top, runsOf, cover, mfiles, disk, tabs, kills>>

\* ingestChunk: run + manifest written under the ingest lock, then the IDB commit.
FoldWrite(t) == Leader(t) /\ step = "idle" /\ ingestBy = None /\ head > ingested /\ top < MaxGen
  /\ LET g == Max(mfiles \cup {top}) + 1 IN
       /\ disk' = disk \cup {g}
       /\ cover' = [cover EXCEPT ![g] = (ingested + 1)..head]
       /\ runsOf' = [runsOf EXCEPT ![g] = runsOf[recorded] \cup {g}]
       /\ mfiles' = mfiles \cup {g}
       /\ top' = g
  /\ ingestBy' = t /\ step' = "folding"
  /\ UNCHANGED <<st, writer, reclaimBy, head, ingested, recorded, tabs, kills>>

FoldCommit(t) == Leader(t) /\ step = "folding"
  /\ recorded' = top /\ ingested' = Max(cover[top])
  /\ ingestBy' = None /\ step' = "idle"
  /\ UNCHANGED <<st, writer, reclaimBy, head, top, runsOf, cover, mfiles, disk, tabs, kills>>

\* A whole compaction step, merged and installed (ReclaimLoad.tla splits it).
Compact(t) == Leader(t) /\ step = "idle" /\ ingestBy = None /\ top < MaxGen
  /\ Cardinality(runsOf[recorded]) >= 2
  /\ LET g == Max(mfiles \cup {top}) + 1 IN
       /\ disk' = disk \cup {g}
       /\ cover' = [cover EXCEPT ![g] = UNION {cover[x] : x \in runsOf[recorded]}]
       /\ runsOf' = [runsOf EXCEPT ![g] = {g}]
       /\ mfiles' = mfiles \cup {g}
       /\ top' = g /\ recorded' = g
  /\ UNCHANGED <<st, writer, ingestBy, reclaimBy, step, head, ingested, tabs, kills>>

\* reclaim: exclusive reclaim lock only if no tab holds it (unlessHeld).
SweepStart(t) == Leader(t) /\ step = "idle" /\ ingestBy = None /\ reclaimBy = None
  /\ ~(\E u \in Tabs : rretry[u])
  /\ ingestBy' = t /\ reclaimBy' = t /\ step' = "sweeping"
  /\ UNCHANGED <<st, writer, store, tabs, kills>>

SweepOne(t) == Leader(t) /\ step = "sweeping"
  /\ \E x \in disk \ (runsOf[recorded] \cup UNION {runsOf[g] : g \in {n \in mfiles : n > recorded}}) :
       x \notin Held /\ disk' = disk \ {x}
  /\ UNCHANGED <<st, writer, ingestBy, reclaimBy, step, head, ingested, recorded, top, runsOf, cover, mfiles, tabs, kills>>

SweepEnd(t) == Leader(t) /\ step = "sweeping"
  /\ mfiles' = {n \in mfiles : n >= recorded}
  /\ ingestBy' = None /\ reclaimBy' = None /\ step' = "idle"
  /\ UNCHANGED <<st, writer, head, ingested, recorded, top, runsOf, cover, disk, tabs, kills>>

\* ---- any tab loads the recorded generation; a retry waits for the reclaim lock shared
RBegin(t) == st[t] = "live" /\ rpc[t] \in {"idle", "loaded"} /\ rheld[t] /= runsOf[recorded]
  /\ rpc' = [rpc EXCEPT ![t] = "opening"] /\ rwant' = [rwant EXCEPT ![t] = runsOf[recorded]]
  /\ UNCHANGED <<st, writer, ingestBy, reclaimBy, step, store, ropen, rheld, rretry, kills>>

ROpen(t) == st[t] = "live" /\ rpc[t] = "opening" /\ (\E x \in rwant[t] \ ropen[t] :
     IF x \in disk THEN ropen' = [ropen EXCEPT ![t] = @ \cup {x}] /\ UNCHANGED rpc
     ELSE ropen' = [ropen EXCEPT ![t] = {}] /\ rpc' = [rpc EXCEPT ![t] = "retry"])
  /\ UNCHANGED <<st, writer, ingestBy, reclaimBy, step, store, rwant, rheld, rretry, kills>>

RRetry(t) == st[t] = "live" /\ rpc[t] = "retry" /\ reclaimBy = None
  /\ rretry' = [rretry EXCEPT ![t] = TRUE] /\ rpc' = [rpc EXCEPT ![t] = "idle"]
  /\ UNCHANGED <<st, writer, ingestBy, reclaimBy, step, store, rwant, ropen, rheld, kills>>

RDone(t) == st[t] = "live" /\ rpc[t] = "opening" /\ ropen[t] = rwant[t]
  /\ rheld' = [rheld EXCEPT ![t] = ropen[t]] /\ ropen' = [ropen EXCEPT ![t] = {}]
  /\ rpc' = [rpc EXCEPT ![t] = "loaded"] /\ rretry' = [rretry EXCEPT ![t] = FALSE]
  /\ UNCHANGED <<st, writer, ingestBy, reclaimBy, step, store, rwant, kills>>

\* ---- the page lifecycle
Freeze(t) == st[t] = "live" /\ st' = [st EXCEPT ![t] = "frozen"]
  /\ UNCHANGED <<writer, ingestBy, reclaimBy, step, store, tabs, kills>>
Thaw(t) == st[t] = "frozen" /\ st' = [st EXCEPT ![t] = "live"]
  /\ UNCHANGED <<writer, ingestBy, reclaimBy, step, store, tabs, kills>>
Release(l, t) == IF l = t THEN None ELSE l
Kill(t) == st[t] /= "dead" /\ kills < MaxKill
  /\ st' = [st EXCEPT ![t] = "dead"] /\ kills' = kills + 1
  /\ writer' = Release(writer, t) /\ ingestBy' = Release(ingestBy, t) /\ reclaimBy' = Release(reclaimBy, t)
  /\ step' = (IF writer = t THEN "idle" ELSE step)
  /\ rpc' = [rpc EXCEPT ![t] = "idle"] /\ rwant' = [rwant EXCEPT ![t] = {}]
  /\ ropen' = [ropen EXCEPT ![t] = {}] /\ rheld' = [rheld EXCEPT ![t] = {}]
  /\ rretry' = [rretry EXCEPT ![t] = FALSE]
  /\ UNCHANGED store

Next ==
  \/ \E t \in Tabs :
       \/ Grant(t) \/ TabAppend(t) \/ FoldWrite(t) \/ FoldCommit(t) \/ Compact(t)
       \/ SweepStart(t) \/ SweepOne(t) \/ SweepEnd(t)
       \/ RBegin(t) \/ ROpen(t) \/ RRetry(t) \/ RDone(t)
       \/ Freeze(t) \/ Thaw(t) \/ Kill(t)

Spec == Init /\ [][Next]_vars

\* ---- invariants
OneWriter == \A t \in Tabs : (ingestBy = t \/ reclaimBy = t) => writer = t
RecordedIntact == runsOf[recorded] \subseteq disk
TabFilesExist == \A t \in Tabs : rheld[t] \cup ropen[t] \subseteq disk
NoAckedLoss == \A s \in 1..head : s > ingested \/ \E x \in runsOf[recorded] : s \in cover[x]
\* What "a frozen leader is accepted" also costs: a live tab whose load
\* found a file gone waits on the reclaim lock a frozen tab holds.
NoTabWaitsOnFrozen == ~\E t, u \in Tabs :
  st[t] = "live" /\ rpc[t] = "retry" /\ reclaimBy = u /\ st[u] = "frozen"
=============================================================================
