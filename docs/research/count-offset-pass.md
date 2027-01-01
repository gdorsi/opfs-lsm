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
| total, warm | 4.08 (3.88 to 4.52) | 0.09 (0.07 to 0.09) |
| last page, warm | 6.00 (4.75 to 7.80) | 0.36 (0.29 to 0.49) |
| last page, warm, after 10 edits | 5.67 (5.50 to 5.71) | 0.13 (0.12 to 0.16) |
| middle page, warm, after 10 edits | 2.89 (2.77 to 2.99) | 0.13 (0.11 to 0.17) |
| total, fresh tab, 4 rounds | 8.68 (8.22 to 23.04) | 0.61 (0.50 to 0.85) |
| last page, fresh tab, after 10 edits, 4 rounds | 13.57 (13.30 to 13.83) | 2.78 (2.31 to 3.39) |
| an edit until 3 watched deep pages are current | 17.67 (14.58 to 18.08) | 0.89 (0.81 to 1.09) |
| first page, fresh tab | 4.32 (2.56 to 5.79) | 4.13 (2.96 to 5.31) |
| search with no match, warm | 4.27 (4.22 to 4.75) | 4.40 (4.34 to 5.19) |

The list is newest first, and each edit moved an issue to its front. The last two rows pass nothing,
so they are the control. The files read for a fresh tab's total went
from 5.4 to 0.2 MB, and for its last page after the edits from 10.6 to 2.5 MB.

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

- **Sources that take turns.** A count over 51,200 keys with newer keys on top, in a Node loop, was up
  to about 20% slower with one every 5 entries or fewer. It was level at one in 7, and took 0.4 of the
  time at one in 16 and 0.1 at one in 100. Both directions gave the same picture, and so did deletes,
  overwrites and 3 mixed sources. A compaction ends that state.
- **Damage that a count no longer meets.** A block that is not read is not decoded, so a damaged one
  goes unnoticed until a read needs it. In a damaged block an offset can also land on the wrong
  record, as a seek could before, since a tab does not check a run's CRC.
- **Bundle bytes.** kv at import went from 18,456 to 18,855 gzip bytes and from 36,516 to 36,968
  brotli bytes after open. docstore went from 50,496 to 50,923.
- **The manifest format.** An index entry is one or two bytes longer. Its version went from 7 to 8.

## What was tried and dropped

- **Searching only after one source had won 8 times in a row.** Up to 40% slower with an overlaid key
  every 10 to 16. Searching after 2 and waiting for 6 only after a short row gains there.
- **A pause of 128 steps after searches that passed few entries.** It took a search for 16 steps, where
  it costs about 3, and it judged entries instead of the row they belong to. Blocks of 4 large values, or
  3 newer keys side by side, looked like poor searches: a fresh tab then read 337 of 489 blocks for 20
  newer keys, where 68 do.
- **Counting a row where `pass` runs.** It never sees a tombstone, which the scan drops first. With every
  other key deleted each step searched, and a count was 2.4 times slower. The merge step counts now.
- **Comparing the whole key in a search.** With 1 KiB that every key of the range shares and every 8th
  key overwritten, a count was 3 times slower. A search now skips those bytes, as a step does.
- **A read-ahead window that outlived a jump.** Ten newer keys close together grew it to 32 blocks, and
  the scan then read every block it was about to jump over. It starts again at 1 after a jump.
- **A reverse pass that left records for the next step.** It gave up while a group of 4 records was
  half read, and left the record next to the bound in case it was the bound. Both looked like poor
  searches, so with a newer key every 300 entries a reverse count was 1.2 times slower than the base.
  The first overlay measurement took one median over both directions and did not show it.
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
