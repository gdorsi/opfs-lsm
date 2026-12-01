# Benchmarks

These tables compare opfs-lsm with the storage a web app would otherwise use: IndexedDB, the IndexedDB option of each framework, and SQLite on OPFS. [bench/README.md](../bench/README.md) describes each workload and how to run it. Under each table is the machine and the commit of its run. Every table here ran on an Apple M5 Max. Runs differ in load, so compare numbers inside one table, not across two.

## Storage calls

Each workload holds 100,000 entries with 16-byte keys and 100-byte values, except the two 8 KiB rows, which hold 6,000 values of 8 KiB under 40-byte keys. The IndexedDB baseline is one object store with one transaction per batch of 1,000, and it calls `commit()` on each one. A rate is the operations over the time from the first storage call to the last, with the store open left out: the opens have their own rows. kv runs with `reserveBytes: 0`, not its default of 24 MiB, since the reserve file holds no data and would count in the disk bytes and its write would land in a timed phase. The bench builds its inputs before the first call and checks the results after the last, so the calls run back to back. A read of a missing key looks up a key that falls between two stored keys. Numbers depend on the machine. To run them yourself, see [bench/README.md](../bench/README.md).

<!-- bench:table storage-calls -->
| Workload | IndexedDB | kv | |
| --- | ---: | ---: | ---: |
| Random writes, batches of 1,000 | 42.9k ops/s | 718k ops/s | 17× |
| Random point reads | 20.0k ops/s | 907k ops/s | 45× |
| Reads of missing keys | 23.7k ops/s | 1.97M ops/s | 83× |
| Full ordered scan | 636k ops/s | 4.82M ops/s | 7.6× |
| Seeks of 100 keys | 4.93k ops/s | 44.7k ops/s | 9.1× |
| Single put, awaited one at a time | 14.6k ops/s | 13.1k ops/s | 0.90× |
| Read-modify-write in one transaction | 0.115 ms | 0.0875 ms | 1.3× |
| Every 8 KiB value in a fresh tab, 500 neighbouring keys a read | 90.4k ops/s | 181k ops/s | 2.0× |
| Every 8 KiB value in a fresh tab, 500 scattered keys a read | 102k ops/s | 66.0k ops/s | 0.65× |
| Opening the database in a fresh tab | 23.7 ms | 7.72 ms | 3.1× |
| The first read after that open | 0.243 ms | 1.22 ms | 0.20× |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M5 Max, load average 1.0 to 3.0, commit 36e2977a. Full results: [2026-11-27T08-53-38-apple-m5-max](results/2026-11-27T08-53-38-apple-m5-max.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The open of the last two rows reads the newest manifest and opens the runs while IndexedDB opens ([research note](research/open-path-round-trips.md#ahead-of-indexeddb-2026-11-26)).

The read-modify-writes are the YCSB F half of `kv/ycsb-a`, zipfian, timed one at a time. Over the whole mix, half of it reads, kv is ahead, at 23.2k against 16.4k ops/s. The two 8 KiB rows are `kv/large-values`: kv is faster when a read asks for neighbouring keys, and slower when its keys are scattered over the store. The bench also measures YCSB A's blind updates, seeks of 10 keys and batched deletes. This table has no row for them.

## Framework adapters

The framework adapters, each against the IndexedDB option its framework ships, at size `small`.

<!-- bench:table framework-adapters -->
| Framework | Workload | IndexedDB option | opfs-lsm | |
| --- | --- | ---: | ---: | ---: |
| TanStack DB | Open and load 91,000 rows | 591 ms | 108 ms | 5.5× |
| TanStack DB | Bulk insert, 100,000 rows in transactions of 1,000 | 20.3k rows/s | 195k rows/s | 9.6× |
| TanStack DB | Serial insert, one row per transaction | 7.23k rows/s | 10.2k rows/s | 1.4× |
| Yjs | Cold load of 500 notes, store open and check included | 142 ms | 72.3 ms | 2.0× |
| Yjs | Editing trace written in one burst, 25,700 updates with no yield between keystrokes | 2.24k edits/s | 34.5k edits/s | 15× |
| Automerge | Cold load of 500 notes, store open and check included | 250 ms | 180 ms | 1.4× |
| Automerge | Write 500 notes | 947 notes/s | 1.01k notes/s | 1.1× |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M5 Max, load average 1.0 to 2.2, commit 36e2977a. Full results: [2026-11-27T09-06-08-apple-m5-max](results/2026-11-27T09-06-08-apple-m5-max.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The IndexedDB options are TanStack DB's `indexedDBCollectionOptions`, y-indexeddb and automerge-repo's `IndexedDBStorageAdapter`. Both TanStack DB collections run in eager mode, the default `syncMode`: a collection loads every row when it opens. `indexedDBCollectionOptions` has no on-demand mode. Opening a collection loads its 91,000 rows, so that row is a time and the others are rates. The Yjs editing trace is a burst: 25,700 updates written with no yield between keystrokes, so kv's group commit folds them into few writes while y-indexeddb commits one transaction per update. What an editor feels is one keystroke typed at 60 Hz, in the next table.

### Typing, then reopening

The editing-trace workloads write the trace's first 25,700 keystrokes, then type the last 300 at one per 60 Hz frame, one update each. A keystroke is timed from the edit to the end of the task after it: what persistence costs the main thread, not the time until the write is stored. Then they open the document cold in a fresh tab, once before kv settles and once after, at size `small`. A cold open is the whole phase: it opens the store, loads the document and checks its text. The last two columns are the IndexedDB option's time over kv's: below 1×, kv is slower.

<!-- bench:table typing-reopening -->
| | y-indexeddb | Yjs on kv | automerge-repo IndexedDB | Automerge on kv | Yjs, kv vs y-indexeddb | Automerge, kv vs IndexedDB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| One keystroke, main-thread time | 0.118 ms | 0.153 ms | 0.294 ms | 0.302 ms | 0.77× ‡ | 0.98× ‡ |
| Frames dropped over 300 keystrokes | 0 | 0 | 0 | 0 | | |
| Cold open before the settle | 10.9 ms | 20.0 ms | 48.5 ms † | 41.1 ms † | 0.55× | 1.2× ‡ |
| Cold open after the settle | 10.1 ms | 29.3 ms | 48.8 ms † | 40.7 ms † | 0.34× | 1.2× ‡ |

Medians of 5 runs per contender, in headless Chrome 158 on Apple M5 Max, load average 1.2 to 2.5, commit f96c5229. Full results: [2026-11-27T11-11-09-apple-m5-max](results/2026-11-27T11-11-09-apple-m5-max.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level).

† The runs of a marked cell form two clusters, so its median hides two states.
<!-- /bench:table -->

Yjs stores each update as it happens. automerge-repo saves a document at most every 100 ms (`saveDebounceRate`), so most Automerge keystrokes write nothing, and Automerge's own load of the document takes most of its cold open on both stores. On kv a cold open includes opening the database in the new tab: 13.9 ms before the settle and 22.3 ms after for Yjs, 6.6 ms and 5.6 ms for Automerge.

### On demand, against SQLite

In on-demand mode the comparison is TanStack DB's SQLite persistence, `@tanstack/browser-db-sqlite-persistence`, which runs wa-sqlite on OPFS in a dedicated WebWorker. Its adapter is patched to send `LIMIT` and equality on numbers to SQLite for filters made of equality and `in`, as [bench/README.md](../bench/README.md) describes. The page query filters with `gte` on `createdAt`, so SQLite still loads the owner's tail for it. Both collections hold 100,000 rows and load only what a query asks for.

<!-- bench:table on-demand-sqlite -->
| Workload | SQLite | opfs-lsm | |
| --- | ---: | ---: | ---: |
| Cold open | 40.0 ms | 9.14 ms | 4.4× |
| First query after a cold open, 6,250 rows | 56.5 ms | 53.3 ms | 1.1× |
| Warm query of one owner, 6,250 rows | 148k rows/s | 295k rows/s | 2.0× |
| 10 rows by id | 2.41k queries/s | 6.12k queries/s | 2.5× |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M5 Max, load average 1.9 to 2.6, commit 36e2977a. Full results: [2026-11-27T09-16-26-apple-m5-max](results/2026-11-27T09-16-26-apple-m5-max.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

[bench/README.md](../bench/README.md) lists every family and workload.

## Goal benchmarks

The tables above time storage calls. These time the questions an app's screens ask. A task tracker with 20,000 issues (about 19,600 left after deletes), 24,000 comments, 120 people, 24 projects and 30 labels is built from its history: an import, then sync batches that move issues between statuses and people, then a settle, then a bulk cancel of one project's backlog and single edits on top. The history leaves a workspace in use: two thirds of the issues are closed, a quarter sit in the backlog, and each person has about two in progress. Each library replays the history through its own write API. It then answers each goal with its own query API and indexes, and every answer is checked against an oracle. [bench/README.md](../bench/README.md#goal-workloads) lists the goals, and [the research note](research/goal-driven-benchmarks.md) explains the method.

Each cell is cold / warm in ms: cold is the first call after opening the store in a fresh tab, warm repeats it. The last column is SQLite's time over docstore's, cold / warm: above 1×, docstore is faster. The two board rows time the 6 reads a project's board asks for as it opens: the issues per status, a page of each of the 4 open statuses and the open issues per person. The first row starts the 6 in one task and times to the last answer, and the second awaits each before it starts the next.

<!-- bench:table goals -->
| Goal | Dexie | SQLite on OPFS | docstore | docstore vs SQLite |
| --- | ---: | ---: | ---: | ---: |
| Issues per status in a project | 4.57 / 2.61 | 4.17 / 0.139 | 2.78 / 0.112 | 1.5× / 1.2× |
| First 50 backlog issues, with assignee and label names | 2.35 / 0.804 | 5.36 / 0.378 | 3.46 / 0.165 | 1.6× / 2.3× |
| The backlog a bulk cancel just emptied | 12.4 / 6.96 | 4.73 / 0.273 | 6.16 / 0.654 | 0.77× / 0.42× |
| Rows at 90% of a project's list | 11.1 / 6.19 | 4.77 / 0.291 | 7.11 / 0.285 | 0.67× / 1.0× ‡ |
| An issue with its comments and their authors | 1.77 / 0.361 | 4.73 / 0.242 | 4.25 / 0.0813 | 1.1× / 3.0× |
| First 50 open issues by priority, with comment counts | 4.36 / 1.61 | 5.64 / 0.333 | 8.55 / 0.397 | 0.66× / 0.84× |
| First 50 open issues with a label | 15.1 / 9.06 | 7.81 / 1.21 | 7.15 / 0.268 | 1.1× / 4.5× |
| First 50 open issues assigned to a person | 4.12 / 1.67 | 6.21 / 0.424 | 4.27 / 0.238 | 1.5× / 1.8× |
| The 50 most recently updated issues | 2.05 / 0.946 | 5.41 / 0.623 | 3.43 / 0.357 | 1.6× / 1.7× |
| Open issues per person, top 10 | 6.50 / 2.90 | 5.40 / 0.257 | 4.23 / 0.293 | 1.3× / 0.88× |
| First 20 issues whose title contains a word | 9.09 / 4.37 | 4.68 / 0.256 | 5.71 / 0.215 | 0.82× / 1.2× |
| A project's board, 6 reads started together | 10.6 / 6.13 | 7.15 / 0.992 | 5.61 / 0.564 | 1.3× / 1.8× |
| The same 6 reads, one after the other | 13.0 / 6.75 | 7.58 / 1.09 | 6.51 / 0.523 | 1.2× / 2.1× |
| Opening the store in a fresh tab, before the backlog issues goal | 10.3 | 27.2 | 14.0 | 1.9× |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M5 Max, load average 1.8 to 2.7, commit 0e356f3f. Full results: [2026-12-01T08-03-23-apple-m5-max](results/2026-12-01T08-03-23-apple-m5-max.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

<!-- bench:table writes -->
| Writes | Dexie | SQLite on OPFS | docstore | docstore vs SQLite |
| --- | ---: | ---: | ---: | ---: |
| Import, mean of 34 batches of up to 1,000 rows | 41.6 ms | 16.0 ms | 11.1 ms | 1.4× |
| Sync, mean of 751 batches of about 50 changes | 4.30 ms | 10.3 ms | 1.68 ms | 6.1× |
| One edit | 0.254 ms | 2.90 ms | 0.173 ms | 17× |
| Backlog canceled, 1,381 issues in one batch | 106 ms | 54.4 ms | 33.5 ms | 1.6× |
| The 50 latest issues, read again after every 10th sync batch | 0.868 ms | 0.398 ms | 0.405 ms | 0.98× ‡ |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M5 Max, load average 1.8 to 2.7, commit 0e356f3f. Full results: [2026-12-01T08-03-23-apple-m5-max](results/2026-12-01T08-03-23-apple-m5-max.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The last row is a read: after every 10th sync batch, the 50 most recently updated issues are read again, as a list on screen would be.

Warm, docstore is faster than SQLite on 7 of the 11 goals, because a tab reads on its own main thread from its cache. SQLite is faster on 3, the emptied backlog, the open issues by priority and the open issues per person, and the runs do not separate the two on the deep window. Cold, docstore is faster than SQLite on 7 of the 11 goals and slower on 4, the emptied backlog, the deep window, the open issues by priority and the title search. Three of the 7 are the backlog issues, a person's issues and the recent issues: their index entries hold the fields of an issue card, so a fresh tab reads no issue document for them. On the other lists a fresh tab loads from OPFS each 32 KiB block its rows sit in, and the rows of one list are scattered over many blocks. docstore has the highest cold median of the three stores on one goal, the open issues by priority. The emptied backlog costs docstore the most: the deletes of the bulk cancel still sit above the settled runs, and the scan steps over each deleted entry until a compaction drops it. A deep window walks every index entry up to the window on docstore, whose index has no count to jump by: `offset` passes over them without copying a key or reading a document. IndexedDB keeps its cache in the browser process, which outlives the tab, so Dexie's cold column is a reload, not a browser restart. SQLite's open runs no statement once the schema exists, so its first query in a fresh tab also reads the schema. On writes, SQLite commits wait for the disk (`synchronous=FULL`, its default) where Dexie and docstore commit with Chrome's relaxed durability, and docstore commits a batch as one transaction per collection where Dexie and SQLite commit it whole.

A board's 6 reads end sooner started together than one after the other on Dexie, cold and warm, by 1.2× and 1.1×. On docstore they end 1.2× sooner cold (5.61 ms against 6.51 ms), and warm the two medians are 8% apart, since a warm read is work on the tab's main thread with nothing to wait for. On SQLite the board takes 7.15 ms together against 7.58 ms in turn cold, and 0.992 ms against 1.09 ms warm.

### At 200,000 issues

A larger workspace from the same simulation, against Dexie: 200,000 issues, 600 people, 120 projects and 60 labels. Its canceled backlog holds about 10,400 issues, which docstore writes in batches of 1,000 events, and those writes sit above the stored data when the goals run. Each cell is cold / warm in ms, as above. The last column is Dexie's time over docstore's: above 1×, docstore is faster.

<!-- bench:table goals-large -->
| Goal | Dexie | docstore | docstore vs Dexie |
| --- | ---: | ---: | ---: |
| Issues per status in a project | 8.67 / 7.04 | 2.98 / 0.137 | 2.9× / 51× |
| First 50 backlog issues, with assignee and label names | 2.92 / 0.864 | 3.30 / 0.180 | 0.89× ‡ / 4.8× |
| The backlog a bulk cancel just emptied | 83.5 / 78.7 | 9.82 / 1.89 | 8.5× / 42× |
| Rows at 90% of a project's list | 23.6 / 19.9 | 13.7 / 0.339 | 1.7× / 59× |
| An issue with its comments and their authors | 1.89 / 0.352 | 4.48 / 0.0817 | 0.42× / 4.3× |
| First 50 open issues by priority, with comment counts | 7.23 / 3.34 | 15.2 / 0.375 | 0.48× / 8.9× |
| First 50 open issues with a label | 33.7 / 28.6 | 12.2 / 0.260 | 2.8× / 110× |
| First 50 open issues assigned to a person | 5.92 / 2.13 | 4.25 / 0.236 | 1.4× / 9.0× |
| The 50 most recently updated issues | 2.17 / 0.982 | 3.32 / 0.373 | 0.65× / 2.6× |
| Open issues per person, top 10 | 9.51 / 5.79 | 4.40 / 0.371 | 2.2× / 16× |
| First 20 issues whose title contains a word | 9.81 / 4.70 | 8.59 / 0.187 | 1.1× ‡ / 25× |
| A project's board, 6 reads started together | 15.7 / 11.5 | 5.90 / 0.638 | 2.7× / 18× |
| The same 6 reads, one after the other | 17.4 / 11.4 | 6.79 / 0.587 | 2.6× / 19× |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M5 Max, load average 1.4 to 2.7, commit 0e356f3f. Full results: [2026-12-01T08-51-16-apple-m5-max](results/2026-12-01T08-51-16-apple-m5-max.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

Warm, docstore is faster than Dexie on all 11 goals, from 2.6× to 110×. Cold, it is faster on 6 and slower on 3, the issue with its comments, the open issues by priority and the recent issues, and the runs do not separate the two on the backlog issues and the title search. IndexedDB cannot put an array field, the issue's labels, in one index with other fields. So Dexie walks each open column of the project newest first, tests each issue's labels, and stops a walk after 50 matches, which reads more issues the rarer the label is. docstore's index holds the label, the project, the status and the update time, so it walks the entries of each open status newest first, together, and stops after 50 issues. Started together, the board's 6 reads end sooner than in turn on both stores when cold, by 1.1× on Dexie and 1.2× on docstore. Warm, the two medians are within 9% on both stores.

The writes that build this workspace: the import of the first 70% of the history, then 7,536 sync batches with no pause between them.

<!-- bench:table writes-large -->
| Writes | Dexie | docstore | docstore vs Dexie |
| --- | ---: | ---: | ---: |
| Import, mean of 310 batches of up to 1,000 rows | 56.4 ms | 15.4 ms | 3.7× |
| Sync, mean of 7,536 batches of about 50 changes | 9.33 ms | 2.86 ms | 3.3× |
| One edit | 0.644 ms | 0.223 ms | 2.9× |
| The 50 latest issues, read again after every 10th sync batch | 1.27 ms | 0.441 ms | 2.9× |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M5 Max, load average 1.4 to 2.7, commit 0e356f3f. Full results: [2026-12-01T08-51-16-apple-m5-max](results/2026-12-01T08-51-16-apple-m5-max.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The whole replay runs at 24.9k changes a second on docstore against 7,619 on Dexie. It writes faster than kv compacts, so a few batches wait for a compaction step: the slowest 0.1% of docstore's sync batches take 303 ms or more, and its slowest took 572 ms, against 39.9 ms and 81.1 ms on Dexie. [The research note](research/compaction-file-waits.md) has what such a batch waits for.

### TanStack DB live queries

The same workspace, written through TanStack DB collections of users, projects, labels and issues, with four screens as live queries: a project's backlog column, a project's open issues with a label, a person's open issues, and the 50 most recently updated issues. Each card has its assignee and label names. In a fresh tab the screens open one after another, as an app's would, each timed to its first answer; only the first starts cold. Then 751 sync batches of about 39 changes land, the first half with no screen open and the second half with all four open. Each batch is timed until it is stored and every open screen shows it. [bench/README.md](../bench/README.md#live-queries) describes the workload. Each cell is the mean per call or batch. The last column is SQLite's time over docstore's, both on demand.

<!-- bench:table live-queries -->
| | IndexedDB, eager | docstore, eager | docstore, on demand | SQLite, on demand | on demand, docstore vs SQLite |
| --- | ---: | ---: | ---: | ---: | ---: |
| Opening the collections in a fresh tab | 163 ms | 54.7 ms | 8.22 ms | 50.3 ms | 6.1× |
| First answer: a project's backlog column | 15.4 ms | 18.4 ms | 16.9 ms | 21.2 ms | 1.3× |
| First answer: open issues with a label | 10.5 ms | 9.58 ms | 9.92 ms | 10.2 ms | 1.0× ‡ |
| First answer: a person's open issues | 6.36 ms | 6.27 ms | 4.33 ms | 7.51 ms | 1.7× |
| First answer: the 50 latest issues | 2.50 ms | 2.49 ms | 6.43 ms | 6.42 ms | 1.0× ‡ |
| A sync batch, no screen open | 2.79 ms | 0.773 ms | 0.759 ms | 13.5 ms | 18× |
| A sync batch, four screens open | 5.00 ms | 3.08 ms | 3.51 ms | 32.6 ms | 9.3× |
| Frames dropped over 376 batches, screens open | 0.5 | 1 | 0 | 20 | |

Medians of 4 runs per contender, in headless Chrome 158 on Apple M5 Max, load average 2.7 to 4.0, commit 0e356f3f. Full results: [2026-12-01T08-47-23-apple-m5-max](results/2026-12-01T08-47-23-apple-m5-max.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The backlog column opens first, so it also starts the label list every screen shares, and the later screens find rows earlier joins loaded. Keeping four screens current adds about 2 ms to a batch on IndexedDB, 2 ms on eager docstore and 3 ms on docstore on demand. On SQLite it adds 19 ms. With no screen open, no contender dropped a frame.

## Bundle size

Importing `@opfs-lsm/kv` adds **20.5 kB** of JavaScript to your main bundle (gzip, 59.0 kB raw). The SharedWorker and the wasm engine are not in it. Both load lazily, on the first `openDb`, and only when a page opens a database:

| | gzip | raw | loaded |
| --- | ---: | ---: | --- |
| Main-thread JS | 20.5 kB | 59.0 kB | at import |
| SharedWorker chunk | 14.5 kB | 42.4 kB | on the first `openDb` |
| wasm engine | 6.7 kB | 16.4 kB | on the first `openDb`, one file for the tab and the SharedWorker |
| **Total after open** | **41.7 kB** | **117.9 kB** | |

For comparison, Dexie is 31.3 kB gzip and `y-indexeddb` adds 1.1 kB on top of Yjs. A page that imports kv but never opens a database never downloads the other 21.2 kB. Each file is compressed on its own (gzip -9), as a server sends it, and CI fails if the main-thread JS passes 20.5 kB gzip or the after-open brotli total passes its budget. To measure it yourself, run `pnpm bench:size`; see [bench/README.md](../bench/README.md#bundle-size).
