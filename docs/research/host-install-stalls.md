# What the slowest sync batches of a large replay wait for

Status: rejected. No code changed. A sweep that removed its files at once and a compaction step
that opened its inputs at once shortened both host steps, and the slowest sync batches did not
move: they wait for the merge in flight.

Date: 2026-12-10. Chrome headless, macOS arm64, Apple M2 Pro, base commit `012db9fb`. Seven other
sessions shared the machine through one bench lock, load average 1.1 to 3.0 at each start. Base and
branch alternated, one run a turn. The branch was the first head of PR 616, `1e0d60f4`.

## Question

[worker-reads.md](worker-reads.md) left the slowest `sync` batches of `tracker/goals` at size
`large` unexplained, with a guess that a tab's install of a compaction's new runs waited for the
read worker. Issue 609 proposed four changes to the host's install and sweep, which run under the
exclusive ingest lock that a flush waiting on a full L0 also waits for. How much of a stall do they
take?

## Where a stall goes

Temporary timers in the SharedWorker and the tab, one replay at `large` per build, docstore alone.
A stalled batch waits for its tab's flush, which waits for a full L0 to get a compaction install.

| in the 3 longest flushes (ms) | base | sweep and opens at once |
|---|---:|---:|
| the tab's flush | 1,005 to 1,245 | 996 to 1,075 |
| waiting for the merge in flight | 861 to 1,110 | 877 to 948 |
| the install (reconcile, manifest, IndexedDB) | 6 | 6 |
| the sweep after it | 47 to 62 | 32 to 34 |
| the flush's own L0 write | 132 to 143 | 116 to 126 |
| the tab's load of the new generation | 1.7 to 2.1 | 1.5 to 1.8 |

The merge is the stall. The tab's load takes 2 ms, so the guess in worker-reads.md was wrong.
Over the replay's 137 installs:

| | base | at once |
|---|---:|---:|
| sweep, sum (p90) | 1,764 ms (28 ms) | 1,246 ms (21 ms) |
| its run removals, about 105 a sweep, sum (p90) | 883 ms (23 ms) | 414 ms (15 ms) |
| listing the level folders, median | 4.3 ms | 3.0 ms |
| opening a step's inputs, sum (p90, max) | 802 ms (29, 59 ms) | 217 ms (6, 15 ms) |

Removals at once still took 15 ms at p90: part of each removal and its Web Lock ran one at a time.

## The benchmark

`node bench/cli.ts run tracker/goals --size large --contenders docstore --reps 1`, 4 runs a side,
the replay phase, median and range:

| | base | at once |
|---|---:|---:|
| changes a second | 18.5k (17.9k to 19.4k) | 19.0k (18.5k to 19.3k) |
| mean sync batch | 3.8 ms (3.6 to 3.9) | 3.7 ms (3.6 to 3.8) |
| slowest 0.1% of sync batches | 852 ms (737 to 901) | 770 ms (705 to 836) |
| slowest sync batch | 1,063 ms (991 to 1,157) | 1,144 ms (1,044 to 1,195) |

`compare` separated none of them, and 2 of 191 series in all, about what chance marks. The sweep
and the opens took 20 to 30 ms off a stall of about 1 s, under the run-to-run spread.

## Judged not worth it

From the same timers, base build:

- **The installed generation passed to the sweep**, to skip the sweep's `reconcile`, its meta read,
  its manifest read and one listing of `m/`: 1.6 to 2 ms per install.
- **Keeping the read-ahead's unused tail.** Of 27,648 read-aheads hit, the bytes past each demand,
  440 at the median and 53 MB in all against 6.8 GB read, were read again by the next read-ahead in
  the same call.
- **Overlapping a run's `finish()`** with the next run's merge: 1,467 finishes waited 1.1 s in all,
  0.5 ms at the median, against 39.8 s of merging.

## Not measured

- A shorter merge, which is where the stall is.
- `kv/compaction-memory`: its runs stopped once the change was dropped.
- Firefox and Safari, sizes below `large`, and a phone.
