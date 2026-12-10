# Memtable pin copies and install costs on the tab

Status: rejected. No code changed. Three changes cut their own cost by 23% to 66× and moved no
number of `tracker/goals` or `kv/ycsb-a`. The memtable and the page cache stay as
[design.md](../design.md), "Memtable" describes them.

Date: 2026-12-10. Chrome 158 headless, macOS arm64, Apple M2 Pro, base `012db9fb`, branch
`63fbd0fb` (`perf/609-memtable-pins`). Seven other sessions shared the machine; every run took
a first-come bench lock and waited for a load average under 4.

## Question

Issue #609 item 3 named three costs on the tab's main thread. Does removing them make a goal faster?

1. A `view` marks every memtable chunk shared, and the next write to each chunk copies it, even
   after the view ended.
2. `advanceTo` flattens and filters every row on an install, though an install at
   `appliedThrough` keeps none.
3. Closing a run walks every page cache entry, once per run.

## What was tried

| change | probe on the real class, base → branch | share of a large replay (tab CPU profile) |
|---|---|---|
| a release counter on the memtable: the last read to end gives the chunks back, so a write after it copies nothing | a view, a get and a write of 10 rows: 15.7 → 12.1 µs | `Memtable.put` 381 ms → 512 ms of 52 s busy (one profile each, wall 71.7 s and 76.1 s) |
| skip the flatten when `through >= appliedThrough` | `advanceTo` on 30,000 rows: 0.615 → 0.016 ms | `advanceTo` 102 ms → 101 ms |
| look up the run's block keys and its filter key, and skip a run whose index was never decoded | 50 runs out of 8,192 pages: 2.72 → 0.041 ms | `dropRun` 22.6 ms → under the listing |

The probe (`micro.ts`, in the PR's evidence comment) imports the classes of each checkout in
Node, 3 alternating runs per side, median.
The profiles are `node bench/probes/cpu-profile.ts tracker/goals replay --contender
tracker/docstore --size large`.

## Why no goal moved

- The pin copy costs about a microsecond per chunk. During `replay` a docstore write uses
  `update`, not a view, and only every 10th sync batch reads, so few writes follow a view.
- While writes arrive, the tab has applied past the seq a flush ingested, so `advanceTo` keeps
  rows and still walks them. The skip fires only on an idle tab.
- The page cache of `small` holds few pages, and at `large` all run drops took 23 ms of a 72 s
  replay.

| gate | base | branch | runs |
|---|---|---|---|
| `tracker/goals` small, `replay` | 33.7k ops/s (32.7k–33.9k) | 33.9k ops/s (33.8k–34.5k), not separated | 5 and 4 |
| `tracker/goals` small, `recent` | 14.8k ops/s (14.4k–16.1k) | 15.1k ops/s (14.9k–15.3k), not separated | 5 and 4 |
| `kv/ycsb-a` small, `ycsb-a` | 14.8k ops/s (14.8k–14.9k) | 14.8k ops/s (14.8k–14.9k), not separated | 4 and 4 |

`compare` marked 8 of 125 tracker series, about what chance marks (6.3), and none of 48 ycsb series. A fifth branch run
overlapped another session's unlocked Chrome work and was dropped.

## Eviction

`evictFrom` takes `q.values().next()` for each eviction. A fresh Set iterator steps over the
slot of every key deleted since the Set last rehashed, so in the probe 20,000 evictions from a
full cache of 8,192 pages took 56 ms, 2.8 µs each. In one run each, `for (const key of q)` took
50 ms and an iterator kept per queue 4.6 ms. It was not adopted: an iterator that does not advance keeps
every older backing table of its Set alive (597.7 MB against 20.1 MB after 2,000 grow and shrink
cycles in Node), and no gate fills the 256 MiB cache. A workload that evicts would need its own
measurement first.

## Not measured

A screen with live queries, where every write is followed by a view (`tanstack-live/screens`),
and a cache smaller than the data.
