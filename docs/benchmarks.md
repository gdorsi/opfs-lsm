# Benchmarks

These tables compare opfs-lsm with the storage a web app would otherwise use: IndexedDB, the IndexedDB option of each framework, and SQLite on OPFS. [bench/README.md](../bench/README.md) describes each workload and how to run it. Under each table is the machine and the commit of its run. Every table here ran on an Apple M2 Pro. Runs differ in load, so compare numbers inside one table, not across two.

## Storage calls

Each workload holds 100,000 entries with 16-byte keys and 100-byte values, except the two 8 KiB rows, which hold 6,000 values of 8 KiB under 40-byte keys. The IndexedDB baseline is one object store with one transaction per batch of 1,000, and it calls `commit()` on each one. A rate is the operations over the time from the first storage call to the last, with the store open left out: the opens have their own rows. kv runs with `reserveBytes: 0`, not its default of 24 MiB, since the reserve file holds no data and would count in the disk bytes and its write would land in a timed phase. The bench builds its inputs before the first call and checks the results after the last, so the calls run back to back. A read of a missing key looks up a key that falls between two stored keys. Numbers depend on the machine. To run them yourself, see [bench/README.md](../bench/README.md).

<!-- bench:table storage-calls -->
| Workload | IndexedDB | kv | |
| --- | ---: | ---: | ---: |
| Random writes, batches of 1,000 | 23.7k ops/s | 451k ops/s | 19× |
| Random point reads | 14.2k ops/s | 548k ops/s | 39× |
| Reads of missing keys | 15.7k ops/s | 1.06M ops/s | 67× |
| Full ordered scan | 388k ops/s | 3.16M ops/s | 8.2× |
| Seeks of 100 keys | 3.26k ops/s | 28.4k ops/s | 8.7× |
| Single put, awaited one at a time | 7.61k ops/s | 8.41k ops/s | 1.1× ‡ |
| Read-modify-write in one transaction | 0.223 ms | 0.136 ms | 1.6× |
| Every 8 KiB value in a fresh tab, 500 neighbouring keys a read | 55.4k ops/s | 139k ops/s | 2.5× |
| Every 8 KiB value in a fresh tab, 500 scattered keys a read | 59.1k ops/s | 130k ops/s | 2.2× |
| Opening the database in a fresh tab | 17.5 ms | 15.5 ms | 1.1× ‡ |
| The first read after that open | 0.240 ms | 1.18 ms | 0.20× |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M2 Pro, load average 2.6 to 5.2, commit 33fc66ec. Full results: [2026-12-01T19-05-25-apple-m2-pro](results/2026-12-01T19-05-25-apple-m2-pro.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The open of the last two rows reads the newest manifest and opens the runs while IndexedDB opens ([research note](research/open-path-round-trips.md#ahead-of-indexeddb-2026-11-26)).

The read-modify-writes are the YCSB F half of `kv/ycsb-a`, zipfian, timed one at a time. Over the whole mix, half of it reads, kv is ahead, at 14.3k against 6,497 ops/s. The two 8 KiB rows are `kv/large-values`: kv is faster whether a read asks for neighbouring keys or for keys scattered over the store. The bench also measures YCSB A's blind updates, seeks of 10 keys and batched deletes. This table has no row for them.

## Framework adapters

The framework adapters, each against the IndexedDB option its framework ships, at size `small`.

<!-- bench:table framework-adapters -->
| Framework | Workload | IndexedDB option | opfs-lsm | |
| --- | --- | ---: | ---: | ---: |
| TanStack DB | Open and load 91,000 rows | 966 ms | 147 ms | 6.6× |
| TanStack DB | Bulk insert, 100,000 rows in transactions of 1,000 | 11.8k rows/s | 144k rows/s | 12× |
| TanStack DB | Serial insert, one row per transaction | 4.86k rows/s | 7.27k rows/s | 1.5× |
| Yjs | Cold load of 500 notes, store open and check included | 222 ms | 103 ms | 2.2× |
| Yjs | Editing trace written in one burst, 25,700 updates with no yield between keystrokes | 2.16k edits/s | 21.8k edits/s | 10× |
| Automerge | Cold load of 500 notes, store open and check included | 358 ms | 249 ms | 1.4× |
| Automerge | Write 500 notes | 630 notes/s | 672 notes/s | 1.1× |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M2 Pro, load average 1.9 to 5.0, commit 33fc66ec. Full results: [2026-12-01T19-21-59-apple-m2-pro](results/2026-12-01T19-21-59-apple-m2-pro.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The IndexedDB options are TanStack DB's `indexedDBCollectionOptions`, y-indexeddb and automerge-repo's `IndexedDBStorageAdapter`. Both TanStack DB collections run in eager mode, the default `syncMode`: a collection loads every row when it opens. `indexedDBCollectionOptions` has no on-demand mode. Opening a collection loads its 91,000 rows, so that row is a time and the others are rates. The Yjs editing trace is a burst: 25,700 updates written with no yield between keystrokes, so kv's group commit folds them into few writes while y-indexeddb commits one transaction per update. What an editor feels is one keystroke typed at 60 Hz, in the next table.

### Typing, then reopening

The editing-trace workloads write the trace's first 25,700 keystrokes, then type the last 300 at one per 60 Hz frame, one update each. A keystroke is timed from the edit to the end of the task after it: what persistence costs the main thread, not the time until the write is stored. Then they open the document cold in a fresh tab, once before kv settles and once after, at size `small`. A cold open is the whole phase: it opens the store, loads the document and checks its text. The last two columns are the IndexedDB option's time over kv's: below 1×, kv is slower.

<!-- bench:table typing-reopening -->
| | y-indexeddb | Yjs on kv | automerge-repo IndexedDB | Automerge on kv | Yjs, kv vs y-indexeddb | Automerge, kv vs IndexedDB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| One keystroke, main-thread time | 0.164 ms † | 0.229 ms † | 0.376 ms | 0.480 ms | 0.72× ‡ | 0.78× ‡ |
| Frames dropped over 300 keystrokes | 0 | 0 | 0 | 0 | | |
| Cold open before the settle | 13.4 ms | 26.4 ms | 63.1 ms | 67.7 ms | 0.51× | 0.93× |
| Cold open after the settle | 12.4 ms | 43.9 ms | 61.7 ms | 68.2 ms | 0.28× | 0.91× |

Medians of 5 runs per contender, in headless Chrome 158 on Apple M2 Pro, load average 2.0 to 10.9, commit 33fc66ec. Full results: [2026-12-01T19-36-28-apple-m2-pro](results/2026-12-01T19-36-28-apple-m2-pro.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level).

† The runs of a marked cell form two clusters, so its median hides two states.
<!-- /bench:table -->

Yjs stores each update as it happens. automerge-repo saves a document at most every 100 ms (`saveDebounceRate`), so most Automerge keystrokes write nothing, and Automerge's own load of the document takes most of its cold open on both stores. On kv a cold open includes opening the database in the new tab: 18.3 ms before the settle and 35.3 ms after for Yjs, 8.7 ms and 7.6 ms for Automerge.

### On demand, against SQLite

In on-demand mode the comparison is TanStack DB's SQLite persistence, `@tanstack/browser-db-sqlite-persistence`, which runs wa-sqlite on OPFS in a dedicated WebWorker. Its adapter is patched to send `LIMIT` and equality on numbers to SQLite for filters made of equality and `in`, as [bench/README.md](../bench/README.md) describes. The page query filters with `gte` on `createdAt`, so SQLite still loads the owner's tail for it. Both collections hold 100,000 rows and load only what a query asks for.

<!-- bench:table on-demand-sqlite -->
| Workload | SQLite | opfs-lsm | |
| --- | ---: | ---: | ---: |
| Cold open | 48.2 ms | 11.7 ms | 4.1× |
| First query after a cold open, 6,250 rows | 86.2 ms | 72.3 ms | 1.2× |
| Warm query of one owner, 6,250 rows | 96.5k rows/s | 210k rows/s | 2.2× |
| 10 rows by id | 1.68k queries/s | 5.37k queries/s | 3.2× |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M2 Pro, load average 2.4 to 3.5, commit 33fc66ec. Full results: [2026-12-01T19-42-49-apple-m2-pro](results/2026-12-01T19-42-49-apple-m2-pro.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

[bench/README.md](../bench/README.md) lists every family and workload.

## Goal benchmarks

The tables above time storage calls. These time the questions an app's screens ask. A task tracker with 20,000 issues (about 19,500 left after deletes), 42,000 comments, 120 people, 24 projects and 30 labels is built from its history: an import, then sync batches that move issues between statuses and people, then a settle, then a sprint close and single edits on top. Each library replays the history through its own write API. It then answers each goal with its own query API and indexes, and every answer is checked against an oracle. [bench/README.md](../bench/README.md#goal-workloads) lists the goals, and [the research note](research/goal-driven-benchmarks.md) explains the method.

Each cell is cold / warm in ms: cold is the first call after opening the store in a fresh tab, warm repeats it. The last column is SQLite's time over docstore's, cold / warm: above 1×, docstore is faster. The two board rows time the 6 reads a project's board asks for as it opens: the issues per status, a page of each of the 4 open statuses and the open issues per person. The first row starts the 6 in one task and times to the last answer, and the second awaits each before it starts the next.

<!-- bench:table goals -->
| Goal | Dexie | SQLite on OPFS | docstore | docstore vs SQLite |
| --- | ---: | ---: | ---: | ---: |
| Issues per status in a project | 5.60 / 3.67 | 5.73 / 0.199 | 2.52 / 0.145 | 2.3× / 1.4× ‡ |
| First 50 todo issues, with assignee and label names | 2.70 / 1.25 | 7.26 / 0.567 | 2.56 / 0.247 | 2.8× / 2.3× |
| The column a sprint close just emptied | 10.4 / 6.57 | 6.36 / 0.318 | 4.41 / 0.614 | 1.4× / 0.52× |
| Rows at 90% of a project's list | 14.0 / 9.93 | 6.56 / 0.379 | 4.94 / 0.356 | 1.3× / 1.1× ‡ |
| An issue with its comments and their authors | 2.22 / 0.495 | 6.48 / 0.350 | 3.04 / 0.145 | 2.1× / 2.4× |
| First 50 open issues by priority, with comment counts | 6.03 / 3.02 | 7.64 / 0.438 | 6.27 / 0.582 | 1.2× ‡ / 0.75× |
| First 50 open issues with a label | 30.8 / 27.1 | 14.0 / 3.97 | 4.79 / 0.408 | 2.9× / 9.7× |
| First 50 open issues assigned to a person | 3.92 / 1.95 | 7.97 / 0.580 | 3.30 / 0.321 | 2.4× / 1.8× |
| The 50 most recently updated issues | 2.56 / 1.31 | 7.19 / 0.815 | 2.64 / 0.476 | 2.7× / 1.7× |
| Open issues per person, top 10 | 7.82 / 4.69 | 7.32 / 0.390 | 3.96 / 0.425 | 1.8× / 0.92× ‡ |
| First 20 issues whose title contains a word | 10.7 / 6.77 | 6.09 / 0.306 | 4.31 / 0.261 | 1.4× / 1.2× ‡ |
| A project's board, 6 reads started together | 16.0 / 11.7 | 12.0 / 2.27 | 6.16 / 1.04 | 1.9× / 2.2× |
| The same 6 reads, one after the other | 18.0 / 12.6 | 12.3 / 2.45 | 6.41 / 0.952 | 1.9× / 2.6× |
| Opening the store in a fresh tab, before the todo issues goal | 23.2 | 34.1 | 21.3 | 1.6× ‡ |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M2 Pro, load average 1.8 to 9.3, commit 33fc66ec. Full results: [2026-12-01T19-49-33-apple-m2-pro](results/2026-12-01T19-49-33-apple-m2-pro.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

<!-- bench:table writes -->
| Writes | Dexie | SQLite on OPFS | docstore | docstore vs SQLite |
| --- | ---: | ---: | ---: | ---: |
| Import, mean of 47 batches of up to 1,000 rows | 65.0 ms | 21.6 ms | 20.0 ms | 1.1× |
| Sync, mean of 851 batches of about 50 changes | 6.70 ms | 14.4 ms | 2.65 ms | 5.4× |
| One edit | 0.439 ms | 1.30 ms | 0.387 ms | 3.4× |
| Sprint close, 1,054 issues in one batch | 142 ms | 76.5 ms | 39.2 ms | 2.0× |
| The 50 latest issues, read again after every 10th sync batch | 1.64 ms | 0.667 ms | 0.395 ms | 1.7× |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M2 Pro, load average 1.8 to 9.3, commit 33fc66ec. Full results: [2026-12-01T19-49-33-apple-m2-pro](results/2026-12-01T19-49-33-apple-m2-pro.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The last row is a read: after every 10th sync batch, the 50 most recently updated issues are read again, as a list on screen would be.

Warm, docstore is faster than SQLite on 5 of the 11 goals, because a tab reads on its own main thread from its cache. SQLite is faster on 2, the column a sprint close emptied and the open issues by priority, and the runs do not separate the two on the issues per status, the deep window, the open issues per person and the title search. Cold, docstore is faster than SQLite on 10 of the 11 goals, and the runs do not separate the two on the open issues by priority. On the todo issues, a person's issues and the recent issues, the index entries hold the fields of an issue card, so a fresh tab reads no issue document for them. On the other lists a fresh tab loads from OPFS each 32 KiB block its rows sit in, and the rows of one list are scattered over many blocks. Dexie has a lower cold median than docstore on 3 goals, the issue with its comments, the open issues by priority and the recent issues. The emptied column costs docstore the most: the deletes of the sprint close still sit above the settled runs, and the scan steps over each deleted entry until a compaction drops it. A deep window walks every index entry up to the window on docstore, whose index has no count to jump by: `offset` passes over them without copying a key or reading a document. IndexedDB keeps its cache in the browser process, which outlives the tab, so Dexie's cold column is a reload, not a browser restart. SQLite's open runs no statement once the schema exists, so its first query in a fresh tab also reads the schema. On writes, SQLite commits wait for the disk (`synchronous=FULL`, its default) where Dexie and docstore commit with Chrome's relaxed durability, and docstore commits a batch as one transaction per collection where Dexie and SQLite commit it whole.

The runs do not separate a board's 6 reads started together from the same 6 reads one after the other, on any of the three stores, cold or warm. On docstore a warm read is work on the tab's main thread with nothing to wait for.

### At 200,000 issues

A larger workspace from the same simulation, against Dexie: 200,000 issues, 600 people, 120 projects and 60 labels. Its sprint close holds about 7,500 issues, which docstore writes in batches of 1,000 events, and those writes sit above the stored data when the goals run. Each cell is cold / warm in ms, as above. The last column is Dexie's time over docstore's: above 1×, docstore is faster.

<!-- bench:table goals-large -->
| Goal | Dexie | docstore | docstore vs Dexie |
| --- | ---: | ---: | ---: |
| Issues per status in a project | 13.1 / 10.7 | 2.97 / 0.181 | 4.4× / 59× |
| First 50 todo issues, with assignee and label names | 4.25 / 1.70 | 3.52 / 0.271 | 1.2× / 6.3× |
| The column a sprint close just emptied | 94.5 / 96.2 | 7.21 / 2.04 | 13× / 47× |
| Rows at 90% of a project's list | 31.2 / 27.9 | 6.33 / 0.462 | 4.9× / 60× |
| An issue with its comments and their authors | 2.92 / 0.584 | 3.45 / 0.140 | 0.84× / 4.2× |
| First 50 open issues by priority, with comment counts | 12.0 / 8.66 | 7.15 / 0.543 | 1.7× / 16× |
| First 50 open issues with a label | 21.0 / 18.4 | 5.74 / 0.369 | 3.7× / 50× |
| First 50 open issues assigned to a person | 6.00 / 2.67 | 4.29 / 0.323 | 1.4× / 8.3× |
| The 50 most recently updated issues | 3.29 / 1.85 | 3.59 / 0.539 | 0.91× / 3.4× |
| Open issues per person, top 10 | 13.9 / 9.31 | 5.53 / 0.662 | 2.5× / 14× |
| First 20 issues whose title contains a word | 12.2 / 6.51 | 4.81 / 0.269 | 2.5× / 24× |
| A project's board, 6 reads started together | 26.5 / 20.8 | 8.36 / 1.43 | 3.2× / 15× |
| The same 6 reads, one after the other | 28.1 / 22.8 | 8.30 / 1.31 | 3.4× / 17× |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M2 Pro, load average 1.6 to 18.6, commit 33fc66ec. Full results: [2026-12-01T20-42-48-apple-m2-pro](results/2026-12-01T20-42-48-apple-m2-pro.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

Warm, docstore is faster than Dexie on all 11 goals, from 3.4× to 60×. Cold, it is faster on 9 and slower on 2, the issue with its comments and the recent issues. IndexedDB cannot put an array field, the issue's labels, in one index with other fields. So Dexie walks the project's issues newest first, tests each one's labels and status, and stops after 50 matches, which reads more issues the rarer the label is. docstore's index holds the label, the project, the status and the update time, so it walks the entries of each open status newest first, together, and stops after 50 issues. Cold or warm, the runs do not separate the board's 6 reads started together from the same reads in turn, on either store.

The writes that build this workspace: the import of the first 70% of the history, then 8,729 sync batches with no pause between them.

<!-- bench:table writes-large -->
| Writes | Dexie | docstore | docstore vs Dexie |
| --- | ---: | ---: | ---: |
| Import, mean of 442 batches of up to 1,000 rows | 87.2 ms | 21.1 ms | 4.1× |
| Sync, mean of 8,729 batches of about 50 changes | 16.1 ms | 3.72 ms | 4.3× |
| One edit | 1.12 ms | 0.378 ms | 3.0× |
| The 50 latest issues, read again after every 10th sync batch | 2.60 ms | 0.432 ms | 6.0× |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M2 Pro, load average 1.6 to 18.6, commit 33fc66ec. Full results: [2026-12-01T20-42-48-apple-m2-pro](results/2026-12-01T20-42-48-apple-m2-pro.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The whole replay runs at 20.2k changes a second on docstore against 4,745 on Dexie. It writes faster than kv compacts, so a few batches wait for a compaction step: the slowest 0.1% of docstore's sync batches take 901 ms or more, and its slowest took 1.48 s, against 109 ms and 168 ms on Dexie. [The research note](research/compaction-file-waits.md) has what such a batch waits for.

### TanStack DB live queries

The same workspace, written through TanStack DB collections of users, projects, labels and issues, with four screens as live queries: a project's todo column, a project's open issues with a label, a person's open issues, and the 50 most recently updated issues. Each card has its assignee and label names. In a fresh tab the screens open one after another, as an app's would, each timed to its first answer; only the first starts cold. Then 851 sync batches of about 34 changes land, the first half with no screen open and the second half with all four open. Each batch is timed until it is stored and every open screen shows it. [bench/README.md](../bench/README.md#live-queries) describes the workload. Each cell is the mean per call or batch. The last column is SQLite's time over docstore's, both on demand.

<!-- bench:table live-queries -->
| | IndexedDB, eager | docstore, eager | docstore, on demand | SQLite, on demand | on demand, docstore vs SQLite |
| --- | ---: | ---: | ---: | ---: | ---: |
| Opening the collections in a fresh tab | 258 ms | 76.3 ms | 12.4 ms | 63.8 ms | 5.2× |
| First answer: a project's todo column | 24.0 ms | 27.2 ms | 21.4 ms | 34.0 ms | 1.6× |
| First answer: open issues with a label | 18.6 ms | 18.7 ms | 20.1 ms | 41.5 ms | 2.1× |
| First answer: a person's open issues | 13.4 ms | 12.9 ms † | 5.72 ms | 9.37 ms | 1.6× |
| First answer: the 50 latest issues | 5.59 ms | 3.49 ms † | 8.85 ms | 11.5 ms | 1.3× |
| A sync batch, no screen open | 4.23 ms | 1.05 ms | 0.850 ms | 18.3 ms | 21× |
| A sync batch, four screens open | 7.10 ms | 3.96 ms | 5.75 ms | 48.2 ms | 8.4× |
| Frames dropped over 426 batches, screens open | 0 | 1 | 26 | 51 | |

Medians of 5 runs per contender, in headless Chrome 158 on Apple M2 Pro, load average 3.1 to 6.2, commit 33fc66ec. Full results: [2026-12-01T20-36-06-apple-m2-pro](results/2026-12-01T20-36-06-apple-m2-pro.md).

† The runs of a marked cell form two clusters, so its median hides two states.
<!-- /bench:table -->

The todo column opens first, so it also starts the label list every screen shares, and the later screens find rows earlier joins loaded. Keeping four screens current adds about 3 ms to a batch on IndexedDB, 3 ms on eager docstore and 5 ms on docstore on demand. On SQLite it adds 30 ms. With no screen open, no contender dropped a frame.

## Bundle size

Importing `@opfs-lsm/kv` adds **20.1 kB** of JavaScript to your main bundle (gzip, 57.3 kB raw). The SharedWorker, the read worker and the wasm engine are not in it. They load lazily, on the first `openDb`, and only when a page opens a database:

| | gzip | raw | loaded |
| --- | ---: | ---: | --- |
| Main-thread JS | 20.1 kB | 57.3 kB | at import |
| SharedWorker chunk | 14.5 kB | 42.4 kB | on the first `openDb` |
| Read worker chunk | 1.1 kB | 2.1 kB | on the first `openDb`, one worker per page |
| wasm engine | 6.7 kB | 16.3 kB | on the first `openDb`, one file for the tab and the SharedWorker |
| **Total after open** | **42.3 kB** | **118.2 kB** | |

For comparison, Dexie is 31.3 kB gzip and `y-indexeddb` adds 1.1 kB on top of Yjs. A page that imports kv but never opens a database never downloads the other 22.2 kB. Each file is compressed on its own (gzip -9), as a server sends it, and CI fails if the main-thread JS passes 20.1 kB gzip or the after-open brotli total passes its budget. To measure it yourself, run `pnpm bench:size`; see [bench/README.md](../bench/README.md#bundle-size).
