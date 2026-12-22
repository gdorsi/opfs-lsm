# Merge L0 once the database is quiet

Status: shipped. A quiet database merges L0 from two runs on ([design.md](../design.md#planning)).

Date: 2026-12-22. Chrome 159 headless, macOS arm64, Apple M2 Pro, base commit `fcb8e1a9`. Base and
branch alternated, one run a turn, 5 runs a side per seed. The load average at the start of a run was
mostly 1 to 3.

## Question

[fourth-profile-pass.md](fourth-profile-pass.md) found that a scan of an emptied column steps over
deletes, and the puts they hide, that wait in separate L0 runs. Compaction starts at four runs, so up
to three stay until more writes come. Does a merge while nobody writes make the next reads faster?

## Result

`tracker/goals` at size `small`, docstore, with a wait of 4 s added to the end of the `prepare` phase.
The published workload has no such wait, so its goals can start before the merge.

| seed 1 | base | quiet merge | |
|---|---:|---:|---:|
| `drainedPage` cold | 5.78 ms | 2.07 ms | 2.79× |
| `drainedPage` warm | 0.837 ms | 0.385 ms | 2.17× |
| `statusPage` cold | 3.71 ms | 2.62 ms | 1.41× |
| `recentActivity` cold | 3.78 ms | 2.74 ms | 1.38× |
| `board` cold | 6.33 ms | 5.48 ms | 1.16× |
| `board` warm | 0.792 ms | 0.694 ms | 1.14× |
| bytes compaction wrote | 161 MB | 196 MB | 1.22× |

Every cold goal of seed 1 was 1.13 to 2.79× faster. On seeds 2 and 3 the medians did not separate,
except `drainedPage` warm on seed 3, 1.08×. The layout explains it: the base kept three L0 runs in 6 of
its 15 runs, 4 of them on seed 1, and had already merged in the others. The branch never kept more than
one. So the merge removes the slow case, and a base that merged by chance reads as fast. No goal got
slower on any seed.

`kv/fillrandom` and `kv/ycsb-a`, 4 runs a side, did not move.

## Cost

- Two runs start a merge where four did, so there are at most twice as many L0 merges. One run is left
  alone: a lone flush would otherwise rewrite up to all of L1.
- The replaced runs stay on disk until the sweep at the next quiet point, as after any compaction: 76
  against 41 MB in the footprint taken 4 s after the last write.

## What was tried first

- A merge of every L0 run at each `settle`, to find the most a merge could gain. It wrote 1.61× the
  compaction bytes, so one run is left alone.
- A quiet merge that only the quiet pass started. A flush that the quiet timer starts was followed by a
  pass with the usual threshold, and the merge waited for a second quiet point. One run of 15 reached
  the goals with three L0 runs. The pass after that flush now merges too.

## Not measured

Size `large`, a phone, and reads that overlap the merge.
