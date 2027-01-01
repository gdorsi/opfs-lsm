# Counts and offsets without a step per entry

Status: shipped. [design.md, "Reads"](../design.md#reads) describes how a scan passes entries, and
[manifest-format.md](../manifest-format.md) the count of puts in the block index.

Date: 2026-12-31. Chrome 159 headless and Node 24.15.0, macOS arm64, Apple M5 Max, base commit
`4da1e4ff`. Other sessions used the machine, and the load average was 4 to 20. The two builds took
turns in every comparison, and instructions were counted where time could not tell.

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
| total, warm | 4.88 (4.53 to 5.48) | 0.09 (0.08 to 0.11) |
| last page, warm | 7.17 (6.33 to 8.00) | 0.42 (0.37 to 0.54) |
| last page, warm, after 10 edits | 6.45 (6.12 to 7.22) | 0.14 (0.13 to 0.17) |
| middle page, warm, after 10 edits | 3.28 (3.21 to 3.41) | 0.14 (0.12 to 0.21) |
| total, fresh tab, 4 rounds | 11.55 (10.85 to 18.15) | 0.68 (0.67 to 1.52) |
| last page, fresh tab, after 10 edits, 4 rounds | 19.54 (18.64 to 21.30) | 2.51 (2.47 to 6.63) |
| an edit until 3 watched deep pages are current | 20.66 (16.38 to 23.12) | 1.02 (0.89 to 1.51) |
| first page, fresh tab | 5.15 (3.41 to 9.86) | 4.81 (3.51 to 11.00) |
| search with no match, warm | 4.98 (4.68 to 5.31) | 5.08 (4.72 to 5.73) |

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

- **Sources that take turns.** A count over 51,200 keys with newer keys on top, in a Node loop, took
  up to 17% more instructions with one every 5 entries or fewer. It was level at one in 6, and took 0.4
  of them at one in 17 and 0.2 at one in 34. That is the worst of 38 layouts, in both directions: rows
  of one length, of two in turn and of random ones, with puts, overwrites and deletes on top. A
  compaction ends that state. Right after an import the newest runs can still be in L0: in one of 8
  Chrome sessions the total then took 7.9 ms, against 9.3. The host merges them 2 s after the last write.
- **Seeks.** A seek of 10 keys takes 0 to 3% more instructions, for the closures that `pass` adds.
- **Blocks past a limit.** A cold count with a `limit` read more blocks than the base in 101 of 1,102
  layouts, 30 against 25 at worst: a short jump keeps the read-ahead window, which then asks past the
  end. A count without a limit never read more.
- **Damage that a count no longer meets.** A block that is not read is not decoded, so a damaged one
  goes unnoticed until a read needs it. In a damaged block an offset can also land on the wrong
  record, as a seek could before, since a tab does not check a run's CRC.
- **Bundle bytes.** kv at import went from 18,457 to 18,879 gzip bytes and from 36,744 to 37,079
  brotli bytes after open. docstore went from 50,641 to 51,011.
- **The manifest format.** An index entry is one or two bytes longer. Its version went from 7 to 8.

## What was tried and dropped

- **Searching only after one source had won 8 times in a row.** Up to 40% slower with an overlaid key
  every 10 to 16. Searching after 2 gains there.
- **Waiting for 6 wins after a row under 6.** Any rule that judges by the last row loses to some order
  of rows: with 2 and 6 in turn each search passed nothing, and a count was 1.7 times slower. A budget
  bounds what searches cost over the whole scan, whatever the order.
- **A pause of 128 steps after searches that passed few entries.** It took a search for 16 steps, where
  it costs about 3, and it judged entries instead of the row they belong to. Blocks of 4 large values, or
  3 newer keys side by side, looked like poor searches: a fresh tab then read 337 of 489 blocks for 20
  newer keys, where 68 do.
- **Counting a row where `pass` runs.** It never sees a tombstone, which the scan drops first. With every
  other key deleted each step searched, and a count was 2.4 times slower. The merge step ends the row now,
  whatever it drops, and the same count takes 1.06 times the instructions.
- **Comparing the whole key in a search.** With 1 KiB that every key of the range shares and every 8th
  key overwritten, a count was 3 times slower. A search now skips those bytes, as a step does.
- **A read-ahead window that outlived a jump.** Ten newer keys close together grew it to 32 blocks, and
  the scan then read every block it was about to jump over. Starting again at 1 after any jump was worse
  where a newer key falls in every second block: 194 reads that wait for each other instead of 3, and
  21 ms instead of 14 in Chrome. Only a jump over more than 3 blocks starts it again, which was no
  slower than the base in Chrome with a newer key every 2 to 6 blocks.
- **A `pass` property on the step of every scan with a limit.** V8 then kept what each seek left until a
  full collection, and a seek of 10 keys took 1.4 times the instructions. Only a count sets it now. Time
  on a busy machine did not show it. `/usr/bin/time -l` counts instructions, and did.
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
