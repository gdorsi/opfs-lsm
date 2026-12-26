# Sorting memtable rows when a read asks for them

Status: shipped. A write leaves its rows unsorted, and a read sorts in the groups of keys it
touches. [design.md, "Memtable"](../design.md#memtable) describes it.

Date: 2026-12-26. Chrome 159 headless, macOS arm64, Apple M2 Pro, base commit `50330e68`. The
one-minute load average was 2 to 5. The two builds took turns, and each write run started a new
browser profile.

## Question

Four passes looked for a cheaper memtable insert, and none shipped one:
[hot-path-profile-pass.md](hot-path-profile-pass.md), [warm-entry-decode.md](warm-entry-decode.md),
[fourth-profile-pass.md](fourth-profile-pass.md) and
[memtable-pin-install-costs.md](memtable-pin-install-costs.md). Can a write skip the insert?

## Why most of the sort was wasted

- The search and the splice of the insert took 17 to 23% of the tab's busy time in a docstore
  replay.
- About 80% of the rows of a docstore write were index entries. A flush dropped most of them before
  any read asked for their index.
- The host flushes from the WAL, never from the tab's memtable, so the order served only reads.

A docstore key starts with a collection id and an index id, four bytes in all. Rows grouped by
those bytes stay unsorted per index until a query asks for that index.

## Writes

The `tracker/goals` history at size `small`, replayed by a page of its own through the benchmark's
docstore contender: 5 runs a side, and the median of each run's mean, base → branch.

| seed | sync batch of 50 events | whole load | bulk edit | single edit | list read again during the sync |
|---:|---|---|---|---|---|
| 1 | 1.532 → 1.332 ms (−13%) | 1,633 → 1,476 ms (−9.6%) | 38.2 → 32.9 ms * | 0.200 → 0.187 ms * | 0.361 → 0.408 ms |
| 7 | 1.530 → 1.322 ms (−14%) | 1,661 → 1,501 ms (−9.6%) | 39.2 → 31.8 ms | 0.197 → 0.189 ms * | 0.334 → 0.407 ms |
| 11 | 1.539 → 1.307 ms (−15%) | 1,662 → 1,489 ms (−10.4%) | 41.1 → 33.3 ms | 0.193 → 0.180 ms * | 0.365 → 0.409 ms * |

`*`: the ranges of the two sides overlap. `import` batches of 1,000 rows did not separate: 13.4 ms
on both sides. Every answer matched the oracle.

The list costs 0.04 to 0.07 ms more because the first read after a flush sorts the rows that
arrived since. The first query of each of six goals after the writes took 1.10 → 1.20 ms for the
same reason, with ranges that overlap.

The benchmark itself, seed 1, 5 runs a side in turn, gave the same picture. `replay` went from 40.1k
to 43.6k ops/s, a sync batch from 1.52 to 1.35 ms, the bulk edit from 40.3 to 33.8 ms, and the list
from 0.364 to 0.425 ms.

```sh
# one run per call, alternating base and branch checkouts, then:
node bench/cli.ts run tracker/goals --contenders docstore --size small --reps 1
node bench/cli.ts compare base.jsonl branch.jsonl
```

## Reads

In the benchmark runs above, no goal's `first` or `warm` separated. `open` was 1.05 to 1.08× faster
in 4 phases and `cold` 1.02 to 1.08× slower in 3. The rest did not separate.

Nine goals in fresh tabs, 7 rounds, seed 1, paired by tab and binding:

| | median difference | pairs where the branch was faster |
|---|---|---|
| `open` | −0.62 ms of 9.07 | 51 of 63 |
| the first call of a tab | +0.26 ms | 12 of 63 |
| `open` and the first call | −0.39 ms of 12.36 | 44 of 63 |
| the next six calls (`first`) | +0.005 ms, 0.9% | 166 of 378 |
| later calls (`warm`) | 0.000 ms | 348 of 882 |

An open no longer sorts the WAL's tail, and the first call sorts the part it reads. The base against
itself gave −0.005 ms on `first`, 196 of 378 pairs. The page's clock steps by 0.005 ms, so `first`
may have lost one step.

## Bulk fill of kv

A tab that writes faster than the host flushes reaches the 16 MiB memtable limit, and one write
then waits for the flush. 100,000 rows of 16-byte keys and 100-byte values, in batches of 1,000,
5 runs a side, count as 37 MB:

| `memtableBytes` | base | branch | the wait |
|---|---:|---:|---|
| 16 MiB, the default | 268 ms | 248 ms | none → one of 57 to 60 ms |
| 64 MiB | 263 ms | 195 ms | none on either side |

`kv/fillrandom` rose from 491k to 653k ops/s. The `load` phase of `kv/ycsb-a` met the limit twice
and fell from 627k to 580k. Its extra flush also left more L0 runs behind the settle. Both ran 5
times a side.

## Variants

| variant | result |
|---|---|
| Only reads sort, never a write | The list during the sync sorted ten batches at once: 0.35 → 0.57 ms. Now a write sorts the rows of a group that a read asked for since the last install. |
| A pin for each `view`, with its own copy of the group map | Warm goals 2 to 4% slower. Views opened between two writes now share a pin. |
| A pin that shares the lists of unsorted rows with the table | A long view kept the rows written after it: 15.2 MB against 0.2 for 150 rows of 100 kB. A pin now copies the lists. |
| A late read of a pin sorts only the pin's rows | Each view that read after a write sorted the group again, 16 to 19 ms for 40,000 rows. The table now sorts its own at the same time. |
| One buffer for all pages of a read worker's answer, tried before the memtable | `first` 3 to 5% faster on scattered pages. Rejected: evicting one page would not free its bytes, so the cache could hold more than `cacheBytes`. |

## Not measured

- Size `large`, a phone, and any browser but Chrome.
- An app that overwrites the same keys without reading them. The rows it replaced count toward the
  limit until a read or a flush, so the tab can ask for a flush earlier.
