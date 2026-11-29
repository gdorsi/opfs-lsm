---------------------------- MODULE ReclaimLoad ----------------------------
\* One writing host (fold + compaction, as in host/engine-host.ts) and tabs
\* that load the recorded generation (db.ts load/retrying). Checks that the
\* reclaim of old runs never pulls a file from under a reader, and that no
\* acked write is lost, across a host crash at any step.
EXTENDS Integers, FiniteSets

CONSTANTS Readers, MaxSeq, MaxGen, MaxCrash, Bug
\* Bug: "none", or a deliberate mutation to show the check bites:
\*   "noRebase"   install swaps runs in the merge's base, not the recorded one
\*   "ignoreRun"  sweep removes runs a tab holds open (no run locks)
\*   "retryBare"  a tab's retry does not hold the reclaim lock

Gens == 0..MaxGen
RunIds == ({"f", "c"} \X (1..MaxGen))
Max(S) == CHOOSE x \in S : \A y \in S : y <= x

VARIABLES
  head, ingested,      \* WAL: seqs acked, seqs folded (IDB meta)
  recorded, idbTop,    \* generation IDB records, highest number IDB saw
  runsOf, cover,       \* manifest g -> run ids; run id -> seqs it holds
  mfiles, disk,        \* manifest numbers and run files in OPFS
  ingestBy, compactBy, \* lock holders: "host" or "none"
  sweeping, live,      \* host holds reclaim exclusively; runs it keeps
  fold, foldRun,       \* fold step and the run it writes
  cpt, cin, cout,      \* compaction step, its inputs and output
  crashes,
  rpc, rgen, rwant, ropen, rheld, rretry

hostVars == <<ingestBy, compactBy, sweeping, live, fold, foldRun, cpt, cin, cout>>
readerVars == <<rpc, rgen, rwant, ropen, rheld, rretry>>
vars == <<head, ingested, recorded, idbTop, runsOf, cover, mfiles, disk, crashes, hostVars, readerVars>>

NextGen == Max(mfiles \cup {idbTop}) + 1
HeldByTabs == UNION {ropen[r] \cup rheld[r] : r \in Readers}
RetryHeld == \E r \in Readers : rretry[r]

Init ==
  /\ head = 0 /\ ingested = 0 /\ recorded = 0 /\ idbTop = 0
  /\ runsOf = [g \in Gens |-> {}] /\ cover = [x \in RunIds |-> {}]
  /\ mfiles = {0} /\ disk = {}
  /\ ingestBy = "none" /\ compactBy = "none" /\ sweeping = FALSE /\ live = {}
  /\ fold = "idle" /\ foldRun = <<"f", 0>>
  /\ cpt = "idle" /\ cin = {} /\ cout = <<"c", 0>>
  /\ crashes = 0
  /\ rpc = [r \in Readers |-> "idle"] /\ rgen = [r \in Readers |-> 0]
  /\ rwant = [r \in Readers |-> {}] /\ ropen = [r \in Readers |-> {}]
  /\ rheld = [r \in Readers |-> {}] /\ rretry = [r \in Readers |-> FALSE]

\* A tab appends; its ack is the IDB commit.
TabAppend == head < MaxSeq /\ head' = head + 1
  /\ UNCHANGED <<ingested, recorded, idbTop, runsOf, cover, mfiles, disk, crashes, hostVars, readerVars>>

\* ---- fold (ingestChunk): run file, manifest file, IDB commit; under ingestLock
FoldRun == fold = "idle" /\ ingestBy = "none" /\ head > ingested /\ NextGen <= MaxGen
  /\ foldRun' = <<"f", NextGen>> /\ ingestBy' = "host" /\ fold' = "run"
  /\ disk' = disk \cup {foldRun'}
  /\ cover' = [cover EXCEPT ![foldRun'] = (ingested + 1)..head]
  /\ UNCHANGED <<head, ingested, recorded, idbTop, runsOf, mfiles, crashes, compactBy, sweeping, live, cpt, cin, cout, readerVars>>

FoldMft == fold = "run" /\ fold' = "mft"
  /\ mfiles' = mfiles \cup {foldRun[2]}
  /\ runsOf' = [runsOf EXCEPT ![foldRun[2]] = runsOf[recorded] \cup {foldRun}]
  /\ UNCHANGED <<head, ingested, recorded, idbTop, cover, disk, crashes, ingestBy, compactBy, sweeping, live, foldRun, cpt, cin, cout, readerVars>>

FoldCommit == fold = "mft" /\ fold' = "idle" /\ ingestBy' = "none"
  /\ recorded' = foldRun[2] /\ idbTop' = foldRun[2]
  /\ ingested' = Max(cover[foldRun])
  /\ UNCHANGED <<head, runsOf, cover, mfiles, disk, crashes, compactBy, sweeping, live, foldRun, cpt, cin, cout, readerVars>>

\* ---- compaction: merge outside ingestLock, install + sweep inside it
Merge == cpt = "idle" /\ compactBy = "none" /\ Cardinality(runsOf[recorded]) >= 2
  /\ runsOf[recorded] \subseteq disk /\ NextGen <= MaxGen
  /\ compactBy' = "host" /\ cpt' = "merged"
  /\ cin' = runsOf[recorded] /\ cout' = <<"c", NextGen>>
  /\ disk' = disk \cup {cout'}
  /\ cover' = [cover EXCEPT ![cout'] = UNION {cover[x] : x \in runsOf[recorded]}]
  /\ UNCHANGED <<head, ingested, recorded, idbTop, runsOf, mfiles, crashes, ingestBy, sweeping, live, fold, foldRun, readerVars>>

\* installStep: rebase on the recorded generation, check inputs are still there.
Install == cpt = "merged" /\ ingestBy = "none" /\ NextGen <= MaxGen
  /\ LET g == NextGen
         base == IF Bug = "noRebase" THEN cin ELSE runsOf[recorded]
     IN /\ cin \subseteq runsOf[recorded]
        /\ runsOf' = [runsOf EXCEPT ![g] = (base \ cin) \cup {cout}]
        /\ mfiles' = mfiles \cup {g}
        /\ recorded' = g /\ idbTop' = g
  /\ ingestBy' = "host" /\ cpt' = "installed"
  /\ UNCHANGED <<head, ingested, cover, disk, crashes, compactBy, sweeping, live, fold, foldRun, cin, cout, readerVars>>

\* An install whose inputs left the recorded generation throws; the pass ends.
InstallStale == cpt = "merged" /\ ingestBy = "none" /\ ~(cin \subseteq runsOf[recorded])
  /\ cpt' = "idle" /\ compactBy' = "none"
  /\ UNCHANGED <<head, ingested, recorded, idbTop, runsOf, cover, mfiles, disk, crashes, ingestBy, sweeping, live, fold, foldRun, cin, cout, readerVars>>

\* reclaim: unlessHeld takes the reclaim lock only if no tab holds it.
SweepStart == cpt = "installed" /\ (Bug = "retryBare" \/ ~RetryHeld)
  /\ sweeping' = TRUE /\ cpt' = "sweep"
  /\ live' = runsOf[recorded] \cup UNION {runsOf[g] : g \in {n \in mfiles : n > recorded}}
  /\ UNCHANGED <<head, ingested, recorded, idbTop, runsOf, cover, mfiles, disk, crashes, ingestBy, compactBy, fold, foldRun, cin, cout, readerVars>>

SweepOne == cpt = "sweep" /\ \E x \in disk \ live :
     /\ (Bug = "ignoreRun" \/ x \notin HeldByTabs)
     /\ disk' = disk \ {x}
  /\ UNCHANGED <<head, ingested, recorded, idbTop, runsOf, cover, mfiles, crashes, hostVars, readerVars>>

EndPass == cpt \in {"installed", "sweep"}
  /\ mfiles' = (IF cpt = "sweep" THEN {n \in mfiles : n >= recorded} ELSE mfiles)
  /\ cpt' = "idle" /\ sweeping' = FALSE /\ ingestBy' = "none" /\ compactBy' = "none"
  /\ UNCHANGED <<head, ingested, recorded, idbTop, runsOf, cover, disk, crashes, live, fold, foldRun, cin, cout, readerVars>>

\* The host dies anywhere: its locks go, its files stay.
Crash == crashes < MaxCrash /\ (fold /= "idle" \/ cpt /= "idle")
  /\ crashes' = crashes + 1
  /\ fold' = "idle" /\ cpt' = "idle" /\ ingestBy' = "none" /\ compactBy' = "none"
  /\ sweeping' = FALSE
  /\ UNCHANGED <<head, ingested, recorded, idbTop, runsOf, cover, mfiles, disk, live, foldRun, cin, cout, readerVars>>

\* ---- a tab loads the recorded generation (paths from IDB's manifest copy)
RBegin(r) == rpc[r] \in {"idle", "loaded"} /\ rgen[r] /= recorded
  /\ (rretry[r] /\ Bug /= "retryBare" => ~sweeping)
  /\ rpc' = [rpc EXCEPT ![r] = "opening"] /\ rgen' = [rgen EXCEPT ![r] = recorded]
  /\ rwant' = [rwant EXCEPT ![r] = runsOf[recorded]]
  /\ UNCHANGED <<head, ingested, recorded, idbTop, runsOf, cover, mfiles, disk, crashes, hostVars, ropen, rheld, rretry>>

\* fs.open: shared run lock, then the existence check.
ROpen(r) == rpc[r] = "opening" /\ (\E x \in rwant[r] \ ropen[r] :
  IF x \in disk
  THEN /\ ropen' = [ropen EXCEPT ![r] = @ \cup {x}]
       /\ UNCHANGED <<rpc, rretry>>
  ELSE /\ ropen' = [ropen EXCEPT ![r] = {}]
       /\ rpc' = [rpc EXCEPT ![r] = IF rretry[r] THEN "gone" ELSE "retry"]
       /\ UNCHANGED rretry)
  /\ UNCHANGED <<head, ingested, recorded, idbTop, runsOf, cover, mfiles, disk, crashes, hostVars, rgen, rwant, rheld>>

\* retrying: wait for the reclaim lock shared, then load again.
RRetry(r) == rpc[r] = "retry" /\ (Bug = "retryBare" \/ ~sweeping)
  /\ rretry' = [rretry EXCEPT ![r] = TRUE]
  /\ rpc' = [rpc EXCEPT ![r] = "idle"] /\ rgen' = [rgen EXCEPT ![r] = -1]
  /\ UNCHANGED <<head, ingested, recorded, idbTop, runsOf, cover, mfiles, disk, crashes, hostVars, rwant, ropen, rheld>>

RDone(r) == rpc[r] = "opening" /\ ropen[r] = rwant[r]
  /\ rheld' = [rheld EXCEPT ![r] = ropen[r]] /\ ropen' = [ropen EXCEPT ![r] = {}]
  /\ rpc' = [rpc EXCEPT ![r] = "loaded"] /\ rretry' = [rretry EXCEPT ![r] = FALSE]
  /\ UNCHANGED <<head, ingested, recorded, idbTop, runsOf, cover, mfiles, disk, crashes, hostVars, rgen, rwant>>

Next ==
  \/ TabAppend \/ FoldRun \/ FoldMft \/ FoldCommit
  \/ Merge \/ Install \/ InstallStale \/ SweepStart \/ SweepOne \/ EndPass \/ Crash
  \/ \E r \in Readers : RBegin(r) \/ ROpen(r) \/ RRetry(r) \/ RDone(r)

Spec == Init /\ [][Next]_vars

\* ---- invariants
TabFilesExist == \A r \in Readers : rheld[r] \cup ropen[r] \subseteq disk
RecordedIntact == runsOf[recorded] \subseteq disk
NoAckedLoss == \A s \in 1..head : s > ingested \/ \E x \in runsOf[recorded] : s \in cover[x]
\* A retry under the reclaim lock never finds a file gone (else CorruptDatabaseError).
RetryNeverGone == \A r \in Readers : rpc[r] /= "gone"
=============================================================================
