# TLA+ models

Exhaustive checks of the concurrency protocols: every interleaving of a few tabs and the host. Z3 and fast-check cover the single-threaded logic.

Run with `pnpm formal:tla`. It needs [tla-mc](https://github.com/ddalton/tla-mc), a Rust TLA+ checker: `cargo install tla-mc --version 0.3.0 --locked`. Each spec takes a few seconds.

## ReclaimLoad.tla

One writing host folds, merges, installs and sweeps, and can crash at any step. Two tabs load the recorded generation, with run locks and the reclaim-lock retry (`db.ts` `retrying`).

Invariants:

- TabFilesExist: a tab never holds a run that was removed.
- RecordedIntact: the recorded generation's runs are on disk.
- NoAckedLoss: every acked seq is in the WAL or in a recorded run.
- RetryNeverGone: a retry under the reclaim lock never finds a file gone.

The `ReclaimLoad-*.cfg` variants each break one of these on purpose, and the script checks that each is violated:

- noRebase: install doesn't rebase on the recorded generation.
- ignoreRun: sweep ignores run locks.
- retryBare: the retry doesn't hold the reclaim lock.

## WriterLeader.tla

The design in #513. Each tab's dedicated Worker asks for `opfs-lsm-writer/<name>`, and the holder flushes, compacts and sweeps. Tabs can freeze, thaw or die. OneWriter, RecordedIntact, TabFilesExist and NoAckedLoss hold, including when the leader dies mid-fold or mid-sweep.

`WriterLeaderFrozen.cfg` adds NoTabWaitsOnFrozen, which is expected to fail. It fails like this:

1. The leader sweeps while a tab is loading, and removes a run the tab was about to open.
2. The leader freezes while it holds the reclaim lock.
3. The tab's retry waits in `holdingFiles` until the leader thaws or dies.

`repair` waits on the ingest lock in the same way. Today this can't happen, because a SharedWorker host doesn't freeze with a tab. It is the follower stall to settle in #513.
