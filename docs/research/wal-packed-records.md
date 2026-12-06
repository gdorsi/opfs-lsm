# Packing a commit group into few WAL records

Status: shipped. A group commit packs its batches into records of up to 63 KiB, and a batch with a
header or a large value keeps a record of its own ([Append](../design.md#append)).

Date: 2026-12-06. Chrome 158 headless, macOS arm64, Apple M2 Pro. Base `29d08d0b`; the change ran
as `29400baa`, and 5 more `yjs/trace` runs per side of the shipped `bc775270` gave the same open,
34.5 against 10.9 ms. Load average 1.3 to 3.6 on 10 cores; base and change alternated run by run.

## Question

A Yjs document persisted in a burst (`yjs/trace`) opened in 33 ms after the settle, against 7.4 ms
for Automerge. Why, and does writing each commit group as few IndexedDB records fix it?

## Why the open was slow

- In a traced open, 31 of 35 ms were Chrome's `indexedDB.open`, 26.8 ms of them in
  `BackingStore::OpenAndVerify.LevelDBScopes`. kv's own meta reads, `headOf` and `readTail` took
  about 1.2 ms.
- The same live data, written as different numbers of WAL records and then flushed and trimmed,
  opened in 9.6 to 11.9 ms after 26 records, 29.5 ms with 26,000 records kept, and 44 to 46 ms with
  26,000 records deleted. The record count decides the cost, not the bytes or the transactions.
  Chrome does not compact the store between opens, so deleted records cost as much as live ones.
- `yjs/trace` persist writes 25,700 puts that wait only on microtasks. Nearly all of them land in
  one commit group, and each was its own `add`: 25,700 records.

These came from throwaway probes, not committed: a Chrome trace of the fresh-tab `load` phase, and
a page that writes 26,000 small values as different record counts, settles, and traces a cold open.

## Verdict

Faster. The cold open after the settle went from 33.3 to 10.6 ms, and the burst persist from 1,142
to 237 ms. Typing one key at a time did not move. Median of 5 runs per side, `--size small`, seed 1:

| series | before | after | ratio |
|---|---:|---:|---:|
| yjs/trace `load`, open | 33.3 ms (28.8–34.3) | 10.6 ms (10.4–11.6) | 3.15× |
| yjs/trace `reopen`, open (before the settle) | 18.2 ms (17.2–18.8) | 10.4 ms (9.83–11.4) | 1.75× |
| yjs/trace `persist`, wall | 1,142 ms (1,131–1,147) | 237 ms (234–237) | 4.83× |
| yjs/trace `persist`, flush | 975 ms (966–980) | 72.8 ms (71.2–73.4) | 13.4× |
| yjs/trace `type`, key | 0.35 ms (0.34–0.36) | 0.36 ms (0.24–0.38) | no difference |
| yjs/many-docs `persist`, wall | 606 ms (597–625) | 213 ms (210–213) | 2.85× |
| yjs/many-docs `load`, open | 55.5 ms (53.2–58.2) | 16.8 ms (16.3–17.7) | 3.31× |
| kv/fillrandom `putburst`, wall | 54.9 ms (54.8–56.7) | 19.3 ms (19.0–19.5) | 2.85× |
| kv/fillrandom `fillsync`, wall | 132 ms (131–139) | 134 ms (134–138) | no difference |
| kv/fillrandom `coldopen`, open | 13.6 ms (12.8–14.3) | 12.1 ms (11.6–12.3) | 1.13× |

- **Limiter after.** One traced open per side: `indexedDB.open` took 31.0 ms before and 7.1 to
  8.3 ms after, and Chrome's `BackingStore::OpenAndVerify.LevelDBScopes` 26.5 ms before and 0.08 ms
  after. What is left is Chrome opening LevelDB (`OpenLevelDB`, 4.6 ms), which no record count moves.
- **Persist.** The flush waited for 25,700 `add` requests, each a clone and a LevelDB put. It now
  waits for about 22, by the bench's byte counts. One `put` awaited at a time (`fillsync`, `type`)
  is a record of its own, as before.
- **Disk.** `navigator.storage.estimate()` after the settle fell from 6.6 to 3.0 MB on `yjs/trace`
  and from 3.8 to 1.9 MB on `yjs/many-docs`: LevelDB keeps per-record overhead, and the deleted
  records until it compacts.

## Seeds and side effects

- On seeds 7 and 13, 5 runs per side each, `putburst` was 2.82 to 2.89× faster and the `coldopen`
  open 1.14 to 1.16× faster, from the records the bursts no longer left. `fillsync` was 0.116
  against 0.118 ms a put on seed 7, and no different on seeds 1 and 13.
- `readmissing` on seed 1 was 100 against 119 ms. It follows the settled layout, which varies from
  run to run on both sides: Read-Amp 1.0 (`L1×4`) reads in 93 to 101 ms, Read-Amp 4.0 (`L0×3 L1×2`
  or `L1×3`) in 115 to 135 ms. Within one layout the change made no difference. On seed 7 it was
  faster, for the same reason.
- The SharedWorker's peak heap on `kv/fillrandom` seed 1 was 28.1 against 50.2 MB. It did not
  repeat on seeds 7 and 13, and the change adds nothing the worker holds: it decodes fewer,
  larger `rows` messages. On `yjs/trace` it fell from 27.1 to 18.5 MB.
- The tab's peak heap on `yjs/trace` rose from 82.4 to 90.7 MB total in the first 5 runs per side,
  and showed no difference in the 5 runs of `bc775270`. The change holds no more per write.

## Design choices

- **Where to pack.** The group already decided which appends commit together, so it packed them in
  the microtask that starts its commit. Packing as each append joined was rejected: it kept a
  growing record per group, and the adds still waited for the group to close. Coalescing in
  `DbImpl.commit` before the WAL was rejected: it duplicated the join window, and appends that
  queued while a group committed would have stayed one record each.
- **63 KiB.** Chrome on LevelDB stores a value over 64 KiB as a blob file with Snappy compression
  ([kv-wal-optimization.md](kv-wal-optimization.md)), a file per record. A 63 KiB record held about
  1,200 Yjs updates, so 25,700 puts took about 22 records, and a larger cap saved nothing worth a file.
- **Records of their own.** An `update` row's header names one seq, so no batch could share it. A
  batch with a large value numbers its values from 0, and kept that numbering alone in its record.
  A batch with a range delete started a record: its `through` resolves to the seq before its
  record, so behind other batches in one record it would not have covered them.
- **Shared seqs.** Every batch of a record resolved with its seq. A seq still named one state: no
  read saw part of a record. The tab landed, announced and posted each record once.
- **Format.** A packed record reads as a record of one batch with more ops, so `DATA_VERSION`
  stayed.

## Not measured

Firefox and Safari, a phone, and a Chrome store on the SQLite backend, which wraps no value in a blob.

## Reproduce

```sh
# base and change in two worktrees, alternating one rep at a time
pnpm bench yjs/trace yjs/many-docs kv/fillrandom --contenders kv --reps 1
node bench/cli.ts compare before.jsonl after.jsonl
```
