# Memtable pin copies and install costs on the tab

Status: rejected. No code changed. In a Node probe, three changes cut their own cost by 23% to
66×, and none moved a number of `tracker/goals` or `kv/ycsb-a`. The memtable stays as
[design.md, "Memtable"](../design.md#memtable) describes it, and the page cache as
[design.md, "Reading a run"](../design.md#reading-a-run) does.

Date: 2026-12-10. Chrome 158 headless, macOS arm64, Apple M2 Pro, base `012db9fb`, branch
`63fbd0fb` (`perf/609-memtable-pins`). Seven other sessions shared the machine; every run took
a first-come bench lock and waited for a load average under 4.

## Question

Issue #609 item 3 named three costs on the tab's main thread. Does removing them make a goal faster?

1. A `view` marked every memtable chunk shared, and the next write to each chunk copied it, even
   after the view had ended.
2. `advanceTo` flattened and filtered every row on an install that did not jump past
   `appliedThrough`, though one that reached `appliedThrough` kept none. An install that jumped
   already skipped the walk.
3. Closing a run walked every page cache entry, once per run.

## What was tried

| change | Node probe, base → branch (median of 3 alternating runs) | tab CPU profile of a large replay, base → branch |
|---|---|---|
| a release counter on the memtable: the last read to end gives the chunks back, so a write after it copies nothing | a view, a get and a write of 10 rows: 15.7 → 12.1 µs | `Memtable.put` 381 → 512 ms self |
| skip the walk when `through >= appliedThrough` | `advanceTo` on 30,000 rows: 0.615 → 0.016 ms | `advanceTo` 102 → 101 ms self |
| look up the run's block keys and its filter key, and skip a run whose index was never decoded | 50 runs out of 8,192 pages: 2.72 → 0.041 ms | `dropRun` 22.6 ms → under the listing |

The profiles are one run per side: 52.3 s busy in the tab of a 71.7 s replay on base, 55.1 s of
76.1 s on the branch.

```sh
# micro.ts is in PR #615's "Probes" comment. From packages/kv of each checkout:
npx tsx ../../bench/results/notes/micro.ts "$PWD/src" base
node bench/probes/cpu-profile.ts tracker/goals replay --contender tracker/docstore --size large
```

## Why no goal moved

- The pin copy cost about a microsecond per chunk. During `replay` a docstore write used
  `update`, not a view, and only every 10th sync batch read, so few writes followed a view.
- While writes arrived, the tab had applied past the seq a flush ingested, so `advanceTo` kept
  rows and still walked them. The skip fired only on an idle tab.
- The page cache of `small` held few pages, and at `large` all run drops took 23 ms of a 72 s
  replay.

| gate | base | branch | runs |
|---|---|---|---|
| `tracker/goals` small, `replay` | 33.7k ops/s (32.7k–33.9k) | 33.9k ops/s (33.8k–34.5k), not separated | 5 and 4 |
| `tracker/goals` small, `recent` | 14.8k ops/s (14.4k–16.1k) | 15.1k ops/s (14.9k–15.3k), not separated | 5 and 4 |
| `kv/ycsb-a` small, `ycsb-a` | 14.8k ops/s (14.8k–14.9k) | 14.8k ops/s (14.8k–14.9k), not separated | 4 and 4 |

```sh
# one run per call, alternating base and branch checkouts, then:
node bench/cli.ts run tracker/goals --contenders docstore --size small --reps 1
node bench/cli.ts run kv/ycsb-a --contenders kv --size small --reps 1
node bench/cli.ts compare base.jsonl branch.jsonl
```

Of the series the test can separate, `compare` marked 8 of 125 for tracker, where chance marks
about 6.3, and 0 of 39 for ycsb, where chance marks about 2.0. A fifth branch tracker run
overlapped another session's unlocked Chrome work and was dropped.

## Eviction

`evictFrom` took `q.values().next()` for each eviction. A fresh Set iterator steps over the
slot of every key deleted since the Set last rehashed, so in the Node probe 20,000 evictions
from a full cache of 8,192 pages took 56 ms, 2.8 µs each (median of 3 runs). In one run each,
`for (const key of q)` took 50 ms and an iterator kept per queue 4.6 ms. The kept iterator was
not adopted: an iterator that does not advance keeps every older backing table of its Set
alive, 597.7 MB against 20.1 MB after 2,000 grow and shrink cycles (`chain.mjs`, one run each),
and no gate fills the 256 MiB cache. A workload that evicts would need its own measurement first.

```sh
# the variants and chain.mjs are in PR #615's "Probes" comment
node --expose-gc chain.mjs keep; node --expose-gc chain.mjs fresh
```

## Not measured

A screen with live queries, where every write is followed by a view (`tanstack-live/screens`),
and a cache smaller than the data.
