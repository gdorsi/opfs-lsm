# A third profile pass: run routing, stored index values and JIT warm-up

Status: shipped. Two changes shipped: a level routes a get with the shared-prefix search over
its runs' largest keys, and a write keeps the stored row's included fields as JSON text until a
diff compares them. Twelve other changes were measured and rejected.

Date: 2026-11-30. Chrome 158 headless and Node 24, macOS arm64, Apple M2 Pro, base commit
`7f3f7d64`. The load average was 1.2 to 2.2. Node levers replay inputs recorded from the
`tracker/goals` history at size `small`: 549,515 memtable puts and 108,994 gets, and docstore's
write CPU against a fake kv. Their spread was 1 to 2%. A full Node replay was too noisy (±5%) to
see a 3% change.

## Question

After [warm-entry-decode.md](warm-entry-decode.md), is there a change in kv or docstore that makes
a write or a warm read measurably faster in Chrome for a few bytes?

## Where the time went

| phase (Chrome profile) | tab busy | largest library costs |
|---|---:|---|
| `tracker/goals` `replay` | 2,352 ms | memtable `lowerBoundKeys` 224 ms, IndexedDB `add` 83 ms, docstore `utf8Pooled` 67 ms, `fieldsValue` 60 ms |
| `yjs/trace` `persist` | 552 ms | IndexedDB `add` 91 ms, `encodeOps` 10 ms |
| `kv/fillrandom` `readrandom` | 389 ms | level `get` 37 ms, `seekSuffix` 28 ms, `pointGet` 15 ms, `findBlock` 14 ms |

- An IndexedDB `add` costs about 2.4 µs a record. One `objectStore()` per commit group instead of
  one per record would save 0.05 µs of it.
- A probe of the memtable search costs about 24 ns inside a chunk and 10 ns over the chunks'
  first keys. The row, key and bytes reads cost more than the compare.
- The bench's warm call is the 2nd to 4th call on a fresh page. `drainedPage` takes 3.8 ms,
  930 µs, 570 µs and 420 µs on its first four calls, and about 240 µs by the 30th. A gain in the
  optimized code does not move the published warm cell.

## Shipped

| change | measured | bytes |
|---|---|---|
| A level finds a get's run with `lowerBoundKeys` over the runs' largest keys, and the run no longer checks the key against its range again | Node gets over 1M keys 5.0 and 5.5% faster (25 rounds × 2). Chrome `readrandom` 614k → 617k ops/s, not separated | kv −37 gzip at import, +54 brotli after open |
| The stored row's included fields stay JSON text, and a diff encodes one only when both sides hold its key | Chrome docstore write CPU 495.7 → 478.7 ms, median of 9, 9 of 9 pairs faster | docstore +39 gzip at import, +21 brotli after open |

## Rejected

| change | result |
|---|---|
| Memtable search reports an exact match, so `put` skips its second compare | 0% |
| Memtable search starts past the prefix `chunkFor` matched | −1.3%, range −2.8 to +1.6% |
| 64 or 128 rows a chunk | −4% in Node, −0.6% in Chrome |
| `encodeInto` instead of the ASCII loop in `utf8Pooled` | −5.9% in Node, −0.4% in Chrome |
| Tuple numbers written from two u32 reads, or a byte loop instead of `set` | −0.4% and 0% |
| Included-fields JSON built by string concatenation | 6% slower |
| An ASCII fast path in the text index's word split | −0.7% |
| A scan whose range ends inside one run reads that run's cursor directly | `drainedPage` −6.6 to −14.8% in Node, 0.769 → 0.760 ms in Chrome, not separated |
| One shared empty array for a scanned entry with an empty value | `assigneeLoad` −4 to −8% in Node, 0.445 → 0.440 ms in Chrome, not separated, +38 brotli |
| `isLiveEntry` inlined in the scan step | +0.3%, range −15 to +5.7% |
| The end bound searched from the start position | `triagePage` −3.1%, range −16.1 to +0.6%, about +60 kv gzip |

## Not built

- **A tag per memtable row**, 3 key bytes after the chunk's shared prefix in a number array. It
  could halve the search, at several hundred gzip bytes, against kv's 69 gzip bytes of headroom at
  import.
- **One WAL record per commit group.** It would cut the IndexedDB `add` calls of a burst of single
  puts, and it changes the WAL format.
- **Fewer calls and allocations per merged entry** in the first calls on a page, the regime the
  warm cells measure. A profile of calls 2 to 4 is the next step.
