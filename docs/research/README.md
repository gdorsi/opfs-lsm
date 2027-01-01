# Research notes

Each note answers one question and keeps the evidence for the answer: what was measured, what was tried and rejected, and the browser or prior-art facts a decision used. A note is dated evidence. It does not describe the product. [design.md](../design.md), [bench/README.md](../../bench/README.md) and the package READMEs say what the code does now.

Read the row before the note. Each row states the learning, so open a note only for its numbers or its reasons.

A note's `Status:` line starts with one of four words:

- `shipped`: the change is in the code, and the note links to the doc that describes it.
- `rejected`: tried or studied, and not adopted. The note says why.
- `open`: a proposal or a question that nothing has settled. Nothing is built.
- `reference`: facts that no single decision owns, such as a browser probe.

## kv writes and open

| Note | Status | Learning |
|---|---|---|
| [kv-wal-optimization.md](kv-wal-optimization.md) | shipped, 2026-11-08 | Reading the WAL costs per row, not per byte. One `ArrayBuffer` per batch and ranged `getAll` took a 250,000-row open from 847 to 351 ms. `maxWalBytes` went to 1 MiB. |
| [wal-packed-records.md](wal-packed-records.md) | shipped, 2026-12-06 | Chrome's IndexedDB open pays per record the WAL ever held, deleted ones included. Packing a commit group into records of up to 63 KiB took a Yjs cold open after a burst from 33.3 to 10.6 ms and its persist from 1,142 to 237 ms. Typing one key at a time did not move. |
| [conditional-write-round-trips.md](conditional-write-round-trips.md) | shipped, 2026-11-13 | Calling `commit()` early saves about 40 µs a write. Posting rows in 4 ms windows lifted kv `fillsync` from 0.69 to 0.78 of tuned IndexedDB to 0.82 to 0.94. |
| [open-path-round-trips.md](open-path-round-trips.md) | shipped, 2026-11-26 | A cold open is a chain of 0.3 to 0.9 ms browser calls. Overlapping its steps took a fresh-tab open from 4.99 to 3.78 ms. Reading the newest manifest and opening its runs while IndexedDB opens took the open from 10.3 to 8.97 ms. |
| [phone-cold-open.md](phone-cold-open.md) | shipped, 2026-12-02 | On a Pixel 4a a cold open took 100 ms against 5 ms for IndexedDB. Each browser call costs 5 to 20 ms there, and the open waited last for the read worker, which takes about 35 ms to start. Starting it before the open lock, with its first folder lookup at its start, took the open from 97.6 to 86.7 ms for 40 gzip bytes. |
| [open-many-runs.md](open-many-runs.md) | shipped, 2026-12-25 | A cold open paid 0.15 ms of browser work per run file, and the tracker's 200,000 issues have over 120. Taking only each run's lock, and opening the file later, took docstore's open and first query from 27.8 to 19.6 ms there. 20,000 did not move. |
| [open-meta-in-tail.md](open-meta-in-tail.md) | rejected, 2026-12-10 | One `m/` listing per open and the WAL meta record read in the tail's transaction saved nothing on a desktop: −0.30 ms per round, quartiles −1.66 to +1.13, over 40 rounds of a 13.6 ms median open. A phone was not measured. |
| [batch-size-caps-prior-art.md](batch-size-caps-prior-art.md) | shipped, 2026-11-11 | Embedded engines cap one write by bytes or memory, never by op count. kv dropped its 10,000-op cap and counts 256 bytes per op in a fixed 8 MiB batch limit. |
| [hot-path-profile-pass.md](hot-path-profile-pass.md) | rejected, 2026-11-24 | The memtable insert was the only hot spot left on kv writes. A keys array saved about 2% of a write for 135 gzip bytes. |
| [memtable-pin-install-costs.md](memtable-pin-install-costs.md) | rejected, 2026-12-10 | Giving memtable chunks back when the last view ends, skipping `advanceTo`'s row walk and dropping a closed run's pages by key cut their own cost by 23% to 66× in Node, and moved no `tracker/goals` or `kv/ycsb-a` number. |
| [memtable-sort-on-read.md](memtable-sort-on-read.md) | shipped, 2026-12-26 | A flush drops most index entries before any read asks for them. Leaving memtable rows unsorted until a read touches their index made tracker sync batches 13 to 15% faster and the load 10%. A list read again during the sync costs 0.05 ms more. |

## kv reads

| Note | Status | Learning |
|---|---|---|
| [coalesced-page-reads.md](coalesced-page-reads.md) | shipped, 2026-11-11 | One read per span of neighbouring pages took a cold `getMany` of 3,000 random ids from 38.8 to 40.7 ms down to 12.6 to 14.6 ms. A read costs about as much as 128 to 256 KiB of extra bytes. |
| [cold-read-run-metadata.md](cold-read-run-metadata.md) | shipped, 2026-11-25 | A fresh tab's first query waited for each run's 128 KiB tail before it could locate a page. Reading the tails at open only moved the wait. Blocks of 32 KiB and the block indexes in the manifest file made cold goals 11 to 33% faster at 200,000 issues with open unchanged. In the IndexedDB manifest copy the indexes cost 3 ms of open at 200,000 issues. |
| [scan-read-ahead.md](scan-read-ahead.md) | shipped, 2026-11-16 | A cold scan reads ahead in a window that doubles up to 32 pages. The read before the board opened went from 32.6 to 15.6 ms at size `large`. |
| [block-scan-bounds.md](block-scan-bounds.md) | shipped, 2026-11-27 | A reverse scan walked a whole block before its first row, and a scan compared each entry of its last block with its end. Without either, the deep window was 1.12× and the recent issues 1.15× faster warm in Chrome. |
| [count-offset-pass.md](count-offset-pass.md) | shipped, 2026-12-31 | Counting whole blocks from their index took a warm total of 100,000 issues from 4.9 to 0.09 ms. Counts take up to 17% more work under a newer key every few entries. |
| [cold-get-filter-budget.md](cold-get-filter-budget.md) | rejected, 2026-11-28 | A cold get that waits for the Bloom filter once guessed blocks pass the filter's bytes read 9 to 19% fewer bytes on the doc-heavy goals, and was slower in Chrome: `deepWindow` cold 11.3 to 12.7 ms, and three cold goals' phases 1.05 to 1.09×. The extra round cost more than the bytes. |
| [scan-shadow-checks.md](scan-shadow-checks.md) | rejected, 2026-12-10 | A `valueContains` match is checked against the newer levels only after the merge has loaded their block for its key, so the check never missed: 0 of 8,535 in Node and none in a Chrome tracker goals run with three L0 runs. Starting those checks' loads together has nothing to overlap. |
| [page-cache-size.md](page-cache-size.md) | rejected, 2026-11-23 | A 64 MiB cache made random reads at size `large` 2 to 83 times slower, for 15 to 26% less memory at peak. `cacheBytes` stays 256 MiB. |
| [async-read-overhead.md](async-read-overhead.md) | reference, 2026-11-30 | A `file.slice().arrayBuffer()` on an OPFS file took 194 to 198 µs in Chrome, against 1.5 to 2 µs for a sync handle's `read()`. The specs ask for a thread hop and a change check, about 20 µs. Half of the rest is a `Blob` that lives in the browser process, and half is a file that Chromium opens again for every read. |
| [opfs-vs-indexeddb-reads.md](opfs-vs-indexeddb-reads.md) | reference, 2026-12-21 | In Chrome an async OPFS read cost 2 to 4 IndexedDB `get`s, 3 to 15 in a batch. |
| [worker-reads.md](worker-reads.md) | shipped, 2026-12-01 | One read worker per page holds each run with a read-only sync access handle and answers batched reads over `postMessage`. On three seeds, 500 scattered values read 3.6 to 4.0× faster in a fresh tab and cold tracker goals 1.2 to 2.9×. An open with data got 0.5 to 5 ms slower. Elsewhere than Chromium the worker reads with `getFile()`. |
| [worker-getfile-spans.md](worker-getfile-spans.md) | shipped, 2026-12-10 | Where the read worker reads with `getFile()`, it reads the nearby blocks of one message as one span. In Firefox, 500 neighbouring 8 KiB values read 1.50× faster in a fresh tab, 10.3 to 6.86 ms. Scattered values and tracker goals did not separate, and Chrome did not move. WebKit in Playwright gave no number. |
| [worker-read-only-handles.md](worker-read-only-handles.md) | rejected, 2026-11-15 | A dedicated WebWorker with read-only sync access handles, asked by `postMessage`, cut a page read from 160 µs to 20 µs. Only Chromium has those handles, and an open of a database with data got 2.4 to 4.8 ms slower. One message per page also slowed two linearlite steps. worker-reads.md shipped the idea with batched replies. |
| [sab-sync-read.md](sab-sync-read.md) | open, 2026-11-25 | The same handles read through a SharedArrayBuffer took a page read from 195 µs to 6.5 µs, with no wait. Cold tracker goals got up to 2× faster and warm reads did not move. Chromium only, on a cross-origin isolated page. |

## kv compaction

| Note | Status | Learning |
|---|---|---|
| [bounded-compaction-memory.md](bounded-compaction-memory.md) | shipped, 2026-11-20 | A streaming merge under one budget, `compactionMemoryBytes`. At 32 MiB the SharedWorker's live set held at 0.81 times the budget and writes stayed as fast. Holds the prior art from other LSM engines (R1 to R10) and what is not built. Its wasm figures predate the AssemblyScript engine. |
| [compaction-file-waits.md](compaction-file-waits.md) | shipped, 2026-11-25 | A compaction step waited on its files for 41 s of 60 s, one call at a time. One write in flight and one window read ahead took the replay at 200,000 issues from 15.1k to 18.3k ops/s. Always on, it slowed writes at 20,000 issues, so only a step a flush waits for overlaps. |
| [quiet-l0-merge.md](quiet-l0-merge.md) | shipped, 2026-12-22 | Merging L0 from two runs on after 2 s without a write made cold tracker goals 1.13 to 2.79× faster on one seed, for 1.22× the compaction bytes. On two others the base had mostly merged already. |
| [host-install-stalls.md](host-install-stalls.md) | rejected, 2026-12-10 | The slowest sync batches of a large replay waited for the compaction merge in flight, about 1 s. The flush also spanned two installs of 3 ms, their sweeps of 9 to 52 ms, and its own L0 writes; the tab's load of the new runs took 2 ms. Sweeping and opening inputs at once moved no replay number apart. |

## kv wasm engine

| Note | Status | Learning |
|---|---|---|
| [wasm-engine-language.md](wasm-engine-language.md) | shipped, 2026-11-23 | The engine was ported from Rust to Zig and to AssemblyScript with the same bytes out. AssemblyScript was 6.5 kB gzipped against 13.3 kB for Rust and 12.8 kB for Zig, used less memory, and ran as fast within the noise. The speed gains came from implementation choices, not from the language. |
| [engine-loop-micro-opts.md](engine-loop-micro-opts.md) | rejected, 2026-12-10 | A `contains()` that tried eight start bytes at a time scanned blocks 0.59 to 0.96 of the time, and the `search` goal did not move: warm 0.291 against 0.288 ms over 4 runs a side. A ping-pong `mergeSort` saved nothing, a pre-reserved `Writer.cut()` 5% of an encode and no replay time, and Barrett reduction in the Bloom filter was 1.05 to 1.19 times slower than `%`. |

## kv correctness

| Note | Status | Learning |
|---|---|---|
| [corruption-hardening-test-suite.md](corruption-hardening-test-suite.md) | shipped, 2026-11-08 | Ten techniques that keep corruption out of kv, each with its prior art and where it lives in the suite. Not built: a deterministic simulator, StrykerJS, coverage. Two prefix-check failures of the 2026-11-08 kill loop are still open. |
| [chrome-kill-findings.md](chrome-kill-findings.md) | reference, 2026-11-08 | Killing Chrome keeps every IndexedDB commit that fired `complete`, but after a browser kill Chrome sometimes deletes the origin's whole IndexedDB store, or drops the OPFS files of the next session from its torn Paths log. Both read to the engine as a power loss. |
| [implicit-invariants.md](implicit-invariants.md) | shipped, 2026-11-30 | About 160 facts the code relied on without a check now have one. 20 counterexamples, 17 fixed: docstore field order and kv `coalesced()` re-entry (both on main), undeletable documents, an automerge load during compaction, yjs session collisions, kv repair gaps, budget steps, storage-full answers and key-limit bounds, and two tanstack-db sync races. |

## Browsers and devices

| Note | Status | Learning |
|---|---|---|
| [opfs-worker-probes.md](opfs-worker-probes.md) | reference, 2026-11-09 | In Chrome, a busy worker's Web Lock was freed 2 to 2.7 s after `terminate()`, and a SharedWorker's read of a file being written failed. Safari kept a page in bfcache while it held a lock and a handle. |
| [background-tabs.md](background-tabs.md) | reference, 2026-12-21 | Desktop Firefox only slows a hidden page's timers. Safari on macOS suspends the process after 4 minutes, with no event. Its open IndexedDB transactions blocked other tabs until June 2026, and in Safari 18.6 it kept its Web Locks. |
| [storage-estimate.md](storage-estimate.md) | shipped, 2026-11-19 | `navigator.storage.estimate()` cannot say when storage runs out. Chrome reports a quota of the usage plus 10 GiB, and Safari's usage lagged a delete by more than 2 s. kv keeps a reserve file and treats the refused write as the signal. |
| [android-device-run.md](android-device-run.md) | reference, 2026-11-13 | In Chromium 160 on a Pixel 4a, kv passed every proof and lost no acked write. WebView 154 has no SharedWorker. A background tab or a locked phone runs on two small cores. |
| [pixel-bench.md](pixel-bench.md) | reference, 2026-12-02 | On a Pixel 4a, kv wrote a random fill 5.1 times as fast as IndexedDB and read random keys 97 times as fast. Single awaited puts were 0.72 times as fast, and a cold open took 100 ms against 5.3 ms. |

## docstore

| Note | Status | Learning |
|---|---|---|
| [derived-index-prior-art.md](derived-index-prior-art.md) | shipped, 2026-11-06 | Derive index entries above the engine, at write time, from the old row read in the same transaction, and write only the difference. Derivation inside the engine (Tarantool vinyl, Cassandra, RocksDB) was rejected. |
| [document-store-prior-art.md](document-store-prior-art.md) | shipped, 2026-11-09 | The prior art behind docstore's layout: a catalog with short ids, tuple-encoded values, one index range per query. Holds the rejected options and the lessons from the deleted `collections` package. Not built: reads inside `update`, live queries matched by key range. |
| [warm-entry-decode.md](warm-entry-decode.md) | shipped, 2026-11-29 | A warm board spent 18% building the entries `queryEntries` returns. Decoding into one array per entry made warm `assigneeLoad` 1.09× faster for 12 brotli bytes. A sorted memtable apply, slab keys and skipping unchanged indexes cost what they saved. |
| [third-profile-pass.md](third-profile-pass.md) | shipped, 2026-11-30 | A level routes a get by its runs' largest keys with the shared-prefix search, for 37 kv gzip bytes fewer at import, and a write keeps stored included fields as text until a diff compares them, 3.7% less docstore write CPU for 21 brotli bytes. Twelve other micro changes did not separate in Chrome: its warm cells are the 2nd to 4th call, before the JIT settles. |
| [fourth-profile-pass.md](fourth-profile-pass.md) | rejected, 2026-12-01 | A memtable tag and string keys were 29% and 54% slower: docstore keys share long prefixes of varying length. A full read-ahead window for a scan with no `limit` made only the Yjs cold load faster, 1.05×, for 81 brotli bytes. |
| [docstore-in-merge.md](docstore-in-merge.md) | rejected, 2026-12-10 | Reading each range of a list in `eq` with parallel `rangeValues` calls and one sync merge did not move `triagePage`, `labelPage` or `myIssues` in Chrome, cold, first or warm. The old merge already started every range at once, and a range's page sits in one block per level. Decoding the leading `eq` values once per page saved a few µs. |
| [live-list-upkeep.md](live-list-upkeep.md) | rejected, 2026-12-10 | Four `tanstack-live/screens` screens cost TanStack's live queries, not docstore: the change feed was about 0.5% of the phase, and the bench never runs `watch`. Reusing a watched list's untouched documents saved at most 2% of a patch-to-callback cycle, and the feed and `before` shortcuts nothing. A reuse is safe only once the feed has shown the snapshot's records. |
| [docstore-small-cleanups.md](docstore-small-cleanups.md) | shipped, 2026-12-10 | `store.batch` writes several collections in one kv update, one IndexedDB commit: a tracker sync batch went from 1.89 to 1.60 ms. Skipping the parse of an unindexed `putMany` did not separate; the parse is 5% of an encode. A catalog read at open, lazy text-index values, `getMany([])` and the `shown` await had one run against six, and were dropped as each under 3% by arithmetic. |

## TanStack DB

| Note | Status | Learning |
|---|---|---|
| [tanstack-backends.md](tanstack-backends.md) | reference, 2026-11-13 | A spike of one app model on three backends. opfs-lsm reached its first 50 rows in 35 to 71 ms, against 1.04 to 2.05 s on TanStack DB's SQLite and IndexedDB persistence. |
| [tanstack-db-drop-in.md](tanstack-db-drop-in.md) | open, 2026-11-23 | A drop-in for TanStack DB on docstore could keep most of the API at an estimated 15 to 20 kB gzip, against 77.5 kB. docstore lacks four things for it. Nothing is built. |

## Adapters

| Note | Status | Learning |
|---|---|---|
| [query-cache-engine.md](query-cache-engine.md) | shipped, 2026-12-05 | Restoring 20 stored query results (826 KB) on a page load in desktop Chrome: IndexedDB 8 ms and OPFS files 9 ms on a reload, kv 15 ms; cold from the entry module 11 to 14 ms against 21. A restore before render puts 20 of 20 results in the first render; the persister alone gives 0. IndexedDB is chosen on the tie rule and ships in `@opfs-lsm/tanstack-query`. Safari and the phone did not run. |
| [query-cache-local-tier.md](query-cache-local-tier.md) | rejected, 2026-12-05 | A bundle of small query results in one localStorage entry (1 MiB, least recently used to IndexedDB) or one IndexedDB record puts 20 results in hand 5.7 ms sooner cold than per-result IndexedDB, but the first render does not move (the app chunk is the wait), a reload is 1.2 ms later, the parse blocks 2.8 ms, and a write is 3.9 ms against 0.18. One key per result beats it everywhere. Two tabs lose updates even under a Web Lock. |

## Bench suite

| Note | Status | Learning |
|---|---|---|
| [benchmark-prior-art.md](benchmark-prior-art.md) | shipped, 2026-11-07 | How LSM engines, browser stores and CRDT libraries benchmark themselves, and the byte counters behind kv's write, read and space amplification. Not built: per-level W-Amp, a measured Read-Amp per get. |
| [goal-driven-benchmarks.md](goal-driven-benchmarks.md) | shipped, 2026-11-16 | A replayed tracker history plus goals replaced the app benchmarks, with one owning workload per access pattern, after TPC-H and LDBC. The first run showed that docstore lacked `offset` and index values. |
| [sqlite-covering-indexes.md](sqlite-covering-indexes.md) | rejected, 2026-11-24 | Covering indexes made the SQLite contender's card lists up to 1.33× faster, the sprint close 1.50× slower and the database 1.33× larger. The contender keeps plain indexes. |

## Write or change a note

- Answer one question per note. Open with the `Status:` line, then a `Date:` line with the browser, the machine, the commit and the noise, when the note has measurements.
- Keep what no other doc records: the numbers with the command that reproduces them, what was tried and rejected with the reason, a browser or prior-art fact with its source, and what was not measured.
- Cut what another doc owns. When a change ships, the doc that describes the behavior gets the description, and the note keeps a link and the evidence.
- Write the code of the note's date in the past tense. A present-tense sentence about the code goes stale without a sign.
- Change the `Status:` line and the row above in the same PR that changes the verdict. A later finding replaces the text it overturns. Do not append a dated section.
- Delete a note when its question no longer exists. Git keeps it.
- Keep each file at 20 KB or less, and keep raw runs out. `pnpm check:docs` checks the size, the status line, the row above and every relative link.

## Text that was cut

The notes were compacted on 2026-11-24. `git show df257487:docs/research/<file>` prints a file as it was before: the full surveys, `lsm-compaction-memory-prior-art.md` (now "Prior art" in bounded-compaction-memory.md), and the raw runs under `page-cache-size/`.
