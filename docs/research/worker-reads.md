# Reading run files through a page-wide read worker

Status: shipped. Tabs read run files through one dedicated Worker per page, which holds each open run
with a read-only sync access handle where the browser has one and answers batched reads over
`postMessage` ([Reading a run](../design.md#reading-a-run), [Where code runs](../design.md#where-code-runs)).
[worker-read-only-handles.md](worker-read-only-handles.md) rejected an earlier version of the same idea, and
[sab-sync-read.md](sab-sync-read.md) reads the same handles through a SharedArrayBuffer.

Date: 2026-12-01. Chrome 158 headless, macOS arm64, Apple M2 Pro. Base `72a223b1`, change at `290c27b5`.
Other work ran on the machine: the load average went from 1.3 to 29 during the runs. Every comparison
alternates its two sides, one run of each in turn.

## Question

A tab read each page of a run file with `file.slice().arrayBuffer()`, about 160 to 195 µs a read in Chrome
([async-read-overhead.md](async-read-overhead.md)). A dedicated Worker reads the same page from a sync
access handle in about 5 µs, and a `postMessage` round trip to it costs 10 to 15 µs. Does a worker that
every tab of a page asks over `postMessage` make cold reads faster, and what does it cost?

## The design

- **One read worker per page.** The first `openDb` of the page starts it, while the open looks up its
  folder and opens IndexedDB. It ends once every database handle of the page closed and its last file closed.
- **The worker owns the open.** It takes the run's shared Web Lock, then opens the file: a sync access
  handle with `mode: "read-only"` where `createSyncAccessHandle` takes that option, else `getFile()`.
  The tab learns the size, or that the file is gone. A close shuts the handle, then frees the lock.
- **Reads go in batches.** The reads a tab issues before the microtask queue is quiet for two turns go as
  one message. The worker answers with one message and transfers a buffer per read. Closes ride the same
  message, after its reads.
- **A closing handle lets go first.** `close()` and the `versionchange` of `destroyDb` wait until the
  worker closed the handle's sync access handles, since an open one makes the folder's removal fail.

## Results

`node bench/cli.ts run kv/fillrandom kv/fillseq kv/ycsb-a kv/two-tabs kv/large-values tracker/goals
--contenders kv,docstore --seed N --reps 1`, five times a side for each of seeds 1, 2 and 3, then
`node bench/cli.ts compare`. 180 runs, none failed, and every read was checked against the model.
Each cell is the median before → after.

| Row | Seed 1 | Seed 2 | Seed 3 |
|---|---:|---:|---:|
| `kv/large-values` 500 scattered 8 KiB values, fresh tab | 14.9 → 3.72 ms | 14.2 → 3.55 ms | 13.6 → 3.84 ms |
| `kv/large-values` 500 neighbouring values, fresh tab | 4.85 → 3.65 ms | 4.31 → 3.51 ms | 4.27 → 3.79 ms, not separated |
| `kv/fillrandom` random gets in a fresh tab, mean | 2.37 → 1.62 µs | 2.29 → 1.58 µs | 2.51 → 1.62 µs |
| `kv/fillrandom` first get after a cold open | 2.06 → 1.20 ms | 2.26 → 1.16 ms | 1.99 → 1.16 ms |
| `kv/ycsb-a` reads while half the calls write, mean | 9.16 → 4.22 µs | 7.27 → 3.12 µs | 7.21 → 3.84 µs, ranges touch |
| Tracker, label page, cold | 12.3 → 5.29 ms | 10.2 → 4.56 ms | 10.5 → 4.87 ms |
| Tracker, triage page, cold | 15.3 → 7.04 ms | 12.6 → 5.74 ms | 13.3 → 6.40 ms |
| Tracker, issue thread, cold | 9.09 → 3.19 ms | 6.07 → 3.01 ms | 6.65 → 3.10 ms |
| Tracker, title search, cold | 10.2 → 4.57 ms | 7.80 → 4.32 ms | 9.02 → 4.61 ms, ranges touch |
| Tracker, board of 6 reads, cold | 8.83 → 6.28 ms | 7.65 → 6.26 ms | 8.60 → 6.25 ms |

- **The cold rows were apart on every seed,** min–max ranges not overlapping, except where the table says
  otherwise. Seed 3's slowest base runs met load spikes, which widened its ranges.
- **Our reading, inferred and not profiled: the time saved is the read wait removed.** A scattered read of
  500 values waits on many pages, and each wait went from an async read to a round trip, so it gained the
  most. Neighbouring values share pages, and gained less.
- **Rows that should not move did not.** Random gets over warm pages, `readseq` and the deep window's warm
  page did not separate on seeds 2 and 3. The warm gets were 1.38 → 1.52 µs on seed 1, with the branch's
  range up to 2.57 µs in a run under load.

## What it costs

- **Opening a database that has data is 0.5 to 5 ms slower.** The open waits for the worker to start and to
  open each run's handle. In a fresh second tab, 4.7 → 7.6 ms on seed 2. A fresh tab's open in
  `kv/large-values` went 9.3 → 11.4 ms and 9.3 → 14.0 ms on seeds 2 and 3. The first get after an open
  gains back about 0.9 ms, so a tab that opens and reads one key is slower by the rest.
- **About 0.2 kB gzip at import and 1 kB brotli after open.** kv's main chunk is 20,059 gzip bytes and
  its total after open is 38,380 brotli bytes, of which the worker is 968. Measured with
  `npx -y node@24 bench/cli.ts size`.
- **The longest sync batches of a large replay stall longer.** `tracker/goals` at size `large`, docstore
  alone, 4 runs a side, alternating: the replay ran at 17.3k → 19.3k changes a second and its mean sync batch
  took 4.51 → 3.96 ms, both apart. The slowest batch of each run took 886 to 961 ms on base and 1,341 to
  1,667 ms with the worker, and the slowest 0.1% of all batches 672 → 934 ms. Those batches wait for a
  compaction step. [host-install-stalls.md](host-install-stalls.md) timed them: the merge in flight took
  nearly all of it, and the tab's load of the new runs about 2 ms.
- **The kv/fillseq memory peak** of the tab measures about 220 or about 420 MB per run, on both sides.
  Two clusters on base and branch alike, so it is not the worker's.

## What was tried and not kept

- **A tab that keeps its own read path as a fallback.** The first version opened each run in the tab with
  `getFile()` and asked the worker for a handle beside it, falling back to the tab's read. Reads were as
  fast, and kv at import was 20.6 kB gzip against a budget of 20.1 kB. With the worker owning the open
  and the `getFile()` fallback, the tab's run-file path left the main chunk.
- **One message per read.** [worker-read-only-handles.md](worker-read-only-handles.md) found it made two
  linearlite steps slower. Batches replace it.

## Not measured

- Firefox and Safari, where the worker reads with `getFile()` and the tab's merged reads of nearby pages
  are gone. [worker-read-only-handles.md](worker-read-only-handles.md) measured the async API at about the
  same cost in a worker as on the main thread, in Chrome only.
- Chrome on Android, sizes above `small`, and memory of the worker beyond the bench's heap samples.
- A page in the back/forward cache that holds read-only handles in Safari, which has no such handle today.
