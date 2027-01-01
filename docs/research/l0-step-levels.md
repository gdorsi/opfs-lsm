# Merge new runs with each other before they rewrite a full level

Status: shipped. While L0 fills, its steps stop above a level that holds more than they have taken, and
what they leave in L1 to L3 moves down once L0 has no step ([design.md](../design.md#planning)).

Date: 2026-12-31. Chrome 159 headless, macOS arm64, Apple M2 Pro, base commit `4da1e4ff`. Base and branch
alternated, one run a turn, with a load average of 1 to 3 at the start of a run.

## Question

[compaction-file-waits.md](compaction-file-waits.md) left one item open: a step of L0 rewrote about
290 MB of L1 for half an L0 stop of new runs. L1's budget was 40 MiB. Can the planner stop that?

## Why L1 grew

The level furthest over its budget went first. While a sync wrote, L0's score stayed above L1's, so L1
was never pushed down, and each L0 step rewrote all of it. In one traced replay of 200,000 issues,
flushes waited 14.4 s of 33.4 s for a merge, and compaction wrote 5.1 GB for 0.77 GB of flushes.

## Result

`tracker/goals` at size `large`, docstore. 5 runs a side. Seed 1 is the full workload, and seeds 2 and 3
are cut to `replay`, `settle`, `recent` and `prepare`. The planner was developed on seed 1. In every row the ranges are apart.

| `replay` | seed 1 | seed 2 | seed 3 |
|---|---:|---:|---:|
| ops/s | 20.9k to 34.2k, 1.64× | 20.8k to 34.9k, 1.68× | 20.7k to 34.7k, 1.67× |
| the whole phase | 59.4 to 46.6 s | 59.8 to 46.4 s | 59.5 to 46.9 s |
| mean `sync` batch | 3.29 to 1.81 ms | 3.30 to 1.75 ms | 3.33 to 1.77 ms |
| p99.9 `sync` batch, range | 934–999 to 16–38 ms | 868–999 to 15–24 ms | 934–999 to 21–31 ms |
| mean `import` batch | 21.4 to 16.3 ms | 21.2 to 16.3 ms | 21.2 to 16.4 ms |
| bytes compaction wrote | 5,043 to 2,323 MB | 5,049 to 2,469 MB | 5,077 to 2,457 MB |

A flush reached the L0 stop 3 to 6 times a replay, against 17. The slowest batch did not get faster, 1.0 to
1.8 s against 1.2 to 1.3 s: a step that goes down through every level is rare, and large.

A simulator of the planner, not Chrome, puts larger syncs in the same order: 1 MB runs of random 4 kB rows at 60 MB/s,
merges at 150 MB/s.

| New rows | the sync | bytes compaction wrote | longest wait of a flush | largest step |
|---|---:|---:|---:|---:|
| 800 MB | 48 to 18 s | 8.4 to 4.1 GB | 1.8 to 2.1 s | 326 to 416 MB |
| 1.6 GB | 112 to 45 s | 19.0 to 8.9 GB | 2.7 to 3.9 s | 430 to 695 MB |
| 3 GB | 238 to 100 s | 39.1 to 19.3 GB | 3.7 to 4.6 s | 528 to 775 MB |

At size `small` the replay did not move, 43.9k against 44.5k ops/s, and neither did `kv/fillrandom`,
`kv/ycsb-a` and `kv/compaction-memory`, 4 runs a side: no flush waited there before.

## Reads

The full workload on seed 1, 4 runs a side at `small` and 5 at `large`. At `small` both sides settled with one level, and of the 191
series one read moved, `board-serial` cold, 7.03 to 6.72 ms. At `large` both settled with two, and two reads moved:
`triagePage` first 2.85 to 2.52 ms, and `labelPage` first 1.98 to 1.76 ms.

## Cost

- **The first write after a large sync.** The `bulk` write of `recent`, 10,400 issues right after the
  replay, took 289 to 380 ms on seed 2. On seeds 1 and 3 the ranges overlapped, 315 against 374 ms and 347 against 356 ms. The merges of
  the new levels were still running: 8 s later it took 331 against 333 ms, seed 2, 4 runs a side.
- **Disk while writes go on.** L1 to L3 can hold 40 MiB each, and may repeat rows of L4. At `prepare`, right after
  the last writes, the folder held 3 to 7% more. `kv/compaction-memory` settled with 48 to 52 MB against 46 MB.
- **The longest wait grows with the sync**, and so does the disk a step needs for its output, as the table above shows.
- **A large database of the old layout** moves its data to the new levels once. In the simulator, with 100 MB written
  right after the open, no flush waited, and compaction wrote 6.6 GB at 1.9 GB of data and 12.7 GB at 3.9 GB, against 1.6 and 1.9 GB.
  The move starts about 2 s after the open, without a write. With 4 or 16 MiB of space left a 138 MB database then asked the
  `onStorageFull` handlers for room, once or twice, and with 40 MiB it did not.
- **Memory of the tab** at `large`: 4 to 6% more at its peak, 814 to 856 MB on seed 2.
- **Bundle size.** 145 to 228 bytes of brotli after open, in the SharedWorker chunk.

## A full disk

A probe in Node: an in-memory folder with a byte limit, 4 kB rows under random keys, a handler that deletes
a share of the rows by key each time it is asked, and 60 more flushes after the first refused write.

- Limits of 60 to 420 MB, a half, a fifth or a twentieth freed: base and branch asked the handler about as
  often and kept about as many rows in all 19 cases, and the reserve came back in each.
- The same with merges slowed to 120 MB/s, so that L0 was full when the disk filled, at 300 and 420 MB, a half or a fifth freed: the
  branch asked 19 to 38 times where the base asked 5 to 8, and kept 6 to 33 MB where the base kept 116 to
  177. The deletes waited in L4, under its budget, above the rows they hide in L5. The base's L1 was far
  over its budget by then, so it went on pushing runs, and the deletes in them, into L2.

The base has the same wait for deletes once its L1 is back under its budget. Moving every run down to the deepest
level while the disk is full kept two to three times the rows where it recovered, 204 against 100 MB and 183 against 71 MB. But a step
that the browser refuses then ended the pass before it asked the handlers, and 7 of 10 cases stopped
recovering. It needs smaller steps and a question after a refused step. Not built.

## What was tried and rejected

- **Leaving the runs of L1 to L3 in place until the database is quiet.** The replay was as fast, and
  trickling writes wrote less. But a database of 20,000 issues then settled with runs in four levels where
  the base had one, and its reads were slower, 3 runs a side: `drainedPage` warm 0.85 to 1.30 ms, `statusCounts` first
  0.48 to 0.62 ms, `board` first 1.49 to 1.83 ms.
- **Slicing a step into L4, or a cap on its bytes,** to shorten the longest wait. In a simulator of the
  planner a database of 2 million issues wrote 20 to 49% more, for a longest wait that was not clearly shorter.
- **Other level counts.** In the simulator two levels above the large ones wrote more, and three to five were alike.
- **Scoring L1 to L3 also while L0 is over half full.** The simulated syncs of up to 1.6 GB took the same steps. But a
  database of the old layout has an L3 far over its new budget, which then went before a full L0: a flush waited 10 s at
  1.9 GB of data and 42 s at 3.9 GB.
- **A read-ahead gate on how full L0 is,** in place of the source count: 18.7 to 20.4 s against 19.7 to 20.7 s.

## Not measured

A phone, Firefox and Safari, and a database of the old layout in Chrome.
