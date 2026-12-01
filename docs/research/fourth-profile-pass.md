# A fourth profile pass: memtable keys, dead index entries and full-scan read-ahead

Status: rejected. No code changed. Three changes were measured and rejected: a numeric tag per
memtable row, memtable keys compared as strings, and a full read-ahead window for a scan with no
`limit`. Two gaps were traced to their cause, and neither has a JavaScript fix.

Date: 2026-12-01. Chrome 158 headless and Node 26.13.1, macOS arm64, Apple M2 Pro, base commit
`5255c445`. The load average was 1.1 to 3.0. Node figures replay the memtable inputs of the
`tracker/goals` history at size `small` (549,514 inserts, 109,077 gets, 70 advances), recorded by
patching `Memtable` in a docstore replay on the memory fs. Two runs of one build were within 1%.

## Question

After [third-profile-pass.md](third-profile-pass.md), is there a change in kv or docstore that makes
a published cell measurably faster for a few bytes? The kv rows had 216 gzip bytes left at import
and 114 brotli bytes after open, and docstore 106 brotli bytes after open.

## Where the time went

| phase (Chrome profile) | tab busy | largest library costs |
|---|---:|---|
| `tracker/goals` `replay` | 2,333 ms | memtable `lowerBoundKeys` 234 ms, IndexedDB `add` in `join` 86 ms, `pooledCopier` 62 ms, memtable `put` 55 ms |
| `yjs/trace` `type` | 90 ms over 300 keystrokes | kv JavaScript under 3 ms. The rest is `(program)`: browser work |
| `yjs/trace` `load` | 21 ms busy, 25 ms idle | Yjs. kv waits on the browser |

In the Node replay the memtable takes 228 ms: `lowerBoundKeys` 55%, the splice in `put` 16%,
`chunkFor` 11%.

A fresh tab's open of `kv/fillrandom` spent 5.6 of 8.2 ms in `indexedDB.open`, and its first get
was three page reads in parallel of 0.8 to 1.0 ms each, one per level. Both are browser time.

## Dead entries in an emptied column

The warm "column a sprint close just emptied" is docstore's slowest warm cell against SQLite
(0.634 against 0.178 ms). A Node probe over 20,000 keys reproduced it: a reverse scan with
`limit: 50` over a range whose 1,000 entries were all deleted took 0.18 ms, against 0.023 ms for
a full page of 50 and 0.0035 ms for a range never written. `settle` left three L0 runs, below the
four that start a compaction, so the deletes and the puts they hide stay in separate runs and the
merge steps over both, about 90 ns an entry. `compareEntry` was 20% of that, mostly on equal keys,
and the merge step another 20%.

A compaction started by deletes would remove the pairs, but in the tracker every index move
writes a delete, so nearly every flush would start one. Nothing was built.

## Rejected

| change | result |
|---|---|
| A tag per memtable row: 3 key bytes after the shared prefix of the chunk's first and last key, searched before the keys | 297 against 230 ms. Rows with an equal tag averaged 132 per search: docstore keys share long prefixes that differ in length within one chunk |
| Memtable keys as one-byte strings in an array per chunk, compared with `<` | 355 against 230 ms. Building the string costs more than the search saves |
| A scan with no `limit` reads its first page and a whole window of 32 pages at once, where it now ramps from one page | `yjs/trace` `load` 8.06 → 7.68 ms (1.05×) at size `small`. Nothing else separated at `small` or `large` in `yjs/trace`, `tanstack/todos` and `kv/fillseq`, 5 runs each. kv +43 gzip at import, +81 brotli after open |

The Chrome A/B ran `pnpm bench yjs/trace tanstack/todos kv/fillseq --contenders kv --reps 5` on
each build, at sizes `small` and `large`.

## Not built

- **A compaction of L0 when the store is idle**, so dead pairs and extra L0 runs go before the
  next read. It would help the emptied column and every cold get, which reads one page per run
  whose filter is not resident.
- **A per-row key cache that holds the bytes after the chunk's shared prefix**, the only memtable
  variant left that could cut the search. The two tried here show that a fixed tag offset does
  not fit docstore keys.
