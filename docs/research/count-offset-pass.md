# Counts and offsets without a step per entry

Status: shipped. [design.md, "Reads"](../design.md#reads) describes how a scan passes entries, and
[manifest-format.md](../manifest-format.md) the count of puts in the block index.

Date: 2026-12-31. Chrome 159 headless and Node 24.15.0, macOS arm64, Apple M5 Max, base commit
`4da1e4ff`. Another session used one or two of the 18 cores, and the load average was 4 to 8. The
two builds took turns in every comparison.

## Question

The LinearLite example pages its list with `offset(page * 50)` and shows `count()` totals in live
queries. Both scanned every entry they covered, so a deep page and a total grew with the data. Can
they answer without a step per entry?

## Where the time went

A warm count of 100,000 index entries took 3.6 ms, all of it JavaScript on the main thread. The merge
made an entry object, compared it with the other sources and judged it, 100,000 times, and the count
used none of it. A cold count also loaded every block it covered, 6.7 MB of files, to learn how many
puts each one held.

## What changed

- **A merge passes what no other source can hide.** The entries of one source that come before the
  next key of every other are live if they are puts. One search finds where that key falls.
- **The block index counts the puts of each block.** A block that lies whole inside the passed part
  adds its count and is not loaded.
- **A block of puts alone is jumped.** The offset table gives the position, so no record is read.

## Results

Chrome, the LinearLite list of 100,000 issues, 8 rounds a side, median ms (range).

| read | base | new |
|---|---:|---:|
| total, warm | 3.84 (3.59 to 4.28) | 0.08 (0.08 to 0.09) |
| last page, warm | 4.80 (4.50 to 4.99) | 0.24 (0.23 to 0.32) |
| total, fresh tab, 4 rounds | 7.67 (7.57 to 8.47) | 0.78 (0.75 to 0.81) |
| last page, fresh tab, 4 rounds | 10.58 (10.49 to 11.08) | 1.48 (1.47 to 1.52) |
| an edit until 3 watched deep pages are current | 13.95 (13.34 to 15.02) | 0.70 (0.62 to 0.73) |
| first page, fresh tab | 4.73 (3.55 to 5.21) | 4.48 (4.00 to 6.31) |
| search with no match, warm | 4.19 (4.11 to 4.38) | 4.28 (4.23 to 4.54) |

The last two rows pass nothing, so they are the control. The files read for a fresh tab's total went
from 6.7 to 1.5 MB, and for its last page from 11.1 to 2.4 MB.

`kv/fillseq` at size `small`, 5 runs a side and seed, the median of each run's mean, base → new. No
range of these rows overlaps.

| phase | seed 1 | seed 7 | seed 11 |
|---|---|---|---|
| `count`, a tenth of the keys | 319 → 5.9 µs | 327 → 5.7 µs | 338 → 5.9 µs |
| `skip`, 50 values after an offset | 60.0 → 16.8 µs | 59.6 → 16.9 µs | 64.8 → 17.6 µs |
| `skipreverse`, the same descending | 55.3 → 18.1 µs | 53.5 → 17.9 µs | 57.9 → 17.9 µs |

The full scan, the seeks, the bounded scans, `getmany` and the reads over deleted ranges did not
separate, and neither did the fills, gets and cold opens of `kv/fillrandom`, the workload that has
nothing to win.

```sh
# one run per call, alternating base and branch checkouts, for seeds 1, 7 and 11, then:
node bench/cli.ts run kv/fillseq --contenders kv --size small --reps 1 --seed 7
node bench/cli.ts compare base.jsonl branch.jsonl
```

## What it costs

- **Sources that take turns.** A count over 100,000 keys with a second source on top, in a Node loop,
  was faster from one overlaid key in 32 up (6.9 to 4.8 ms at 32, 6.8 to 0.9 ms at 300) and slower
  where the overlay is denser: 10.8 to 11.9 ms at one in 2, 8.4 to 9.6 ms at one in 5, and 7.1 to
  8.9 ms with one key in 16 deleted. A compaction ends that state.
- **Bundle bytes.** kv at import went from 18,456 to 18,816 gzip bytes and from 36,516 to 36,919
  brotli bytes after open. docstore went from 50,496 to 50,893.
- **The manifest format.** An index entry is one or two bytes longer. Its version went from 7 to 8.

## What was tried and dropped

- **Searching only after one source had won 8 times in a row.** Up to 40% slower with an overlaid key
  every 10 to 16, since each search still gained little, and 2 times slower with every other key
  deleted. A pause of 128 steps after a search that passed fewer than 16 entries replaced it.
- **Passing the count of puts to the block scan as an argument of its closure.** V8 kept that closure
  in a slower tier, and a search with no match went from 4.2 to 12 ms. The count now travels with the
  block's bytes.
- **Passing under a range-delete mark.** A put there is live by its seq, which passing does not read.
  Those scans still step.

## Not done

- **A count of puts per run.** A total would then read no block index, but every total here is of one
  index of a collection, which shares its runs with the others.
- **The tables of [benchmarks.md](../benchmarks.md) were not republished.** They are from another
  machine.
