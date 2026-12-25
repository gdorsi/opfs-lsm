# Opening a database with many runs

Status: shipped. `openDb` takes the lock of each run and opens no run file. The read worker opens a
file at its first read, or once no lock request waits
([Installing a generation](../design.md#installing-a-generation)). Opening all runs earlier, and
checking all runs with one folder listing, were rejected.

Date: 2026-12-25. Chrome 159 headless, macOS arm64, Apple M5 Max, base commit `e84eae7e`. Nothing
else ran a benchmark. The base commit against itself differed by about 0.5 ms per open.

## Question

docstore opens in a fresh tab in 16 ms at 20,000 issues and in about 30 ms at 200,000
(`tracker/goals`, Apple M2 Pro). The first screen of both reads the same few pages. What does the
larger database pay for?

## Verdict

It paid for one file open per run. A database of 350 MB has 87 to 120 runs, and each open costs the
browser process about 0.15 ms, one after another, however many the tab asks for at once. A first
screen reads a few of those files.

| `openDb` waits for | kv open, before | after | per round |
|---|---:|---:|---:|
| every file, all asked for at the start | 22.06 ms | 20.18 ms | −2.36 ms |
| every lock, and one listing per level folder | 21.74 ms | 17.49 ms | −4.4 ms |
| every lock (shipped) | 22.56 ms | 12.31 ms | −9.90 ms, quartiles −11.20 to −8.57 |

`node bench/probes/open-paired.ts --entries 350000 --value-bytes 1000`, one fresh tab per open, the
builds in turn, 8 rounds for the shipped row. A database of 100,000 small entries, with 5 runs,
opens in 10.5 ms.

The first `get` went from 1.19 to 2.63 ms, since it now opens the files it reads. Open and first
`get` together went from 23.75 to 14.94 ms.

docstore opens through kv. A throwaway probe filled one tracker database per seed, and both builds
opened it in turn in fresh tabs and asked one goal of `tracker/goals` (`statusPage`, `issueThread`
or `board`). Every answer was checked, and none was wrong. Seeds 1, 7 and 11, medians, and the
median and quartiles of the difference per pair:

| docstore, ms | before | after | per pair | pairs faster |
|---|---:|---:|---:|---:|
| 200,000 issues, 123 to 126 runs: open | 24.64 | 15.39 | −9.52 (−12.06 to −5.90) | 45 of 45 |
| first query | 2.76 | 3.97 | +1.05 (+0.32 to +1.51) | 2 of 45 |
| open and first query | 27.83 | 19.59 | −9.02 (−11.44 to −4.31) | 45 of 45 |
| 20,000 issues, 10 or 11 runs: open and first query | 18.25 | 18.24 | +0.28 (−1.57 to +1.74) | 39 of 83 |

The small database was the control. It has few files, and it did not move. The number of files decides
the gain, not the number of documents: the LinearLite demo has far fewer files at 200,000 small issues, and its first
rows came no sooner. Those runs measured the
code before a fix that review asked for (below). The final code, on seeds 23 and 42, took open and
first query at 200,000 issues from 30.40 to 21.75 ms and from 29.17 to 21.15 ms, faster in 29 of 30
pairs, and at 20,000 issues it was faster in 11 of 24. `kv/fillrandom` and `kv/ycsb-a` at size
`small`, 5 runs per build in turn, got no worse in any phase.

## Why not the cheaper-looking changes

**All files at the start.** The head start opened 16 runs while IndexedDB opened, and the rest after
it answered. Asking for all of them at once saved 2.36 ms: the browser process takes the opens one
by one, so the last one ends little sooner.

**One listing instead of one check per run.** A tab must know that a run is there after it has the
lock, because the host could have removed it before. Chrome makes a file handle for each entry it
lists, so a listing of 100 runs costs about as much as 100 lookups.

**More than one background open at a time.** The worker opens the held files one by one, once no lock
request waits. Opening 4 or 16 at a time did not separate from one at a time at 20,000 issues, in 26 rounds.

## Why an open needs no check

The host already removes no file while a tab holds the reclaim lock. It now also asks for the lock
that a tab holds while it is inside `openDb`, with `ifAvailable`, and lets it go at once. A tab
inside `openDb` therefore finds every run of the generation it reads. The model
`packages/kv/formal/reclaim-hold` explores that rule and finds the lost read when the host ignores
the open lock.

`navigator.locks.query()` would answer the same question, but in Chrome it evicts pages from the
back/forward cache.

A later load, after a flush, still takes the lock and then checks the file.

## What it costs

A run that is gone under the recorded manifest, which only corruption causes, no longer refuses the
open, and no longer has an older intact manifest take its place during the open. The read that needs
the file has the host look for one, then rejects with `CorruptDatabaseError`. The next open reads
that manifest if there is one. A lost large value already failed its read and not the open.

The first version also skipped the check in a later load, when the tab had opened an empty database.
No lock kept the files then, so a compaction could remove a run between the tail read and the run
lock, and a healthy database read as corrupt. Review found it. The tests did not, because `MemoryFs`
still checked each file. It now answers as the read worker does.

## Not measured

- The `tracker/goals` workload of the bench suite, before and after.
- Firefox and Safari, where the read worker reads with `getFile()`.
- A phone, where each browser call costs 5 to 20 ms ([phone-cold-open.md](phone-cold-open.md)). The
  gain per run should be larger there.
