# Span reads in the read worker where it reads with `getFile()`

Status: shipped. The read worker reads the nearby blocks of one message as one span where it has no
read-only sync access handle ([Where code runs](../design.md#where-code-runs)).

Date: 2026-12-10. Firefox 159 headless through Playwright, Chrome 158.0.8127.108 headless, macOS arm64,
Apple M2 Pro. Base `012db9fb`, change at `5206af64`. Seven other agents benchmarked on the machine in
turn, one at a time; every comparison alternates its two sides, one run of each in turn.

## Question

[worker-reads.md](worker-reads.md) moved run reads to a worker. Where the worker has no read-only
sync access handle, as in Firefox and Safari, it read each block with its own
`file.slice().arrayBuffer()`, and the tab's merged reads of nearby blocks were gone. Does reading the
nearby blocks of a message as one span bring them back?

## The change

- **Spans per file, per message.** The worker sorts a message's reads of one file by offset and joins
  reads less than 128 KiB apart into spans of at most 1 MiB, the limits of
  [coalesced-page-reads.md](coalesced-page-reads.md). One `slice().arrayBuffer()` reads each span.
- **A buffer per block.** Each block is copied out of its span, so the tab's cache never holds a span
  for one block.
- **No quiet-turn wait.** The tab already sends the reads of a turn as one message. Reusing the tab's
  `coalesceReads` in the worker cost 304 brotli bytes after open, against 234 for spans built from the
  message.

## Results

`node bench/cli.ts run kv/large-values tracker/goals --size small --reps 1`, 4 runs a side, then
`node bench/cli.ts compare`. kv/large-values in Firefox ran at `236fb605`, the same reads before the
span grouping moved into one function. Firefox and WebKit ran through a Node loader that swaps the bench's
Chrome driver for Playwright's browser. Each cell is the median (min–max).

| Row | Base | Change |
|---|---:|---:|
| Firefox, `kv/large-values` 500 neighbouring 8 KiB values, fresh tab, mean `getMany` | 10.3 ms (10.2–10.5) | 6.86 ms (6.81–6.88) |
| Firefox, `kv/large-values` 500 scattered values, fresh tab, mean `getMany` | 9.81 ms (9.70–9.88) | 9.90 ms (9.88–9.91), not separated |
| Firefox, `tracker/goals` cold and `first` of every goal | | none separated |
| Chrome, `kv/large-values` and `tracker/goals`, 217 series | | none slower |

- **Neighbouring values gained 1.50×.** Their blocks are adjacent, so one read per block became a few
  spans of up to 1 MiB. Scattered values did not gain, and why was not traced.
- **Firefox's tracker goals did not separate.** The base runs ranged wide (deepWindow cold 8.20 to 18.1 ms)
  and the change's ranged tight (8.76 to 9.60 ms), and no goal's medians moved apart in 4 runs a side.
- **The gap limit fits Firefox.** In a dedicated Worker on Firefox 159, a `slice().arrayBuffer()` took
  about 100 µs and 1 MiB about 0.8 ms, so a read costs about as much as 128 KiB of bytes, as in Chrome.
  One span of 8 neighbouring 32 KiB blocks took 200 to 300 µs, against 450 to 550 µs for the 8 reads at once.
- **Chrome reads the same way.** Its worker reads through sync handles, and only the batch loop changed.
  Chrome's one separated series was the worker's memory peak, 101.4 → 93.5 MB.

## What was not kept

- **A synchronous batch loop for sync handles.** Storing each open file as itself rather than a promise
  would answer a batch with no promise. The change above already reads a file's blocks in one loop, one
  promise per file rather than three per block, against about 20 µs a block for the round trip.
- **A counter in place of the worker's chain of pending work.** It runs once per message, and a counter
  is no shorter.
- **One `released` post per close batch.** A host answers each post by restarting a 2 s idle timer, so
  several posts cost a host nothing more than one.

## Not measured

- Safari. In Playwright's WebKit 27.2, kv at the base commit failed `kv/large-values` at size `tiny` with
  `CorruptDatabaseError: sst size` before any timed read, so WebKit gave no number.
- Phones, and sizes above `small`.
