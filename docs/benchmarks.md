# Benchmarks

These tables compare opfs-lsm with the storage a web app would otherwise use: IndexedDB, the IndexedDB option of each framework, and SQLite on OPFS. [bench/README.md](../bench/README.md) describes each workload and how to run it. Every table ran on one Apple M2 Pro from one commit, both named below each table. Runs differ in load, so compare numbers inside one table, not across two.

## Storage calls

Each workload holds 100,000 entries with 16-byte keys and 100-byte values, except the two 8 KiB rows, which hold 6,000 values of 8 KiB under 40-byte keys. The IndexedDB baseline is one object store with one transaction per batch of 1,000, and it calls `commit()` on each one. A rate is the operations over the time from the first storage call to the last, with the store open left out: the opens have their own rows. kv runs with `reserveBytes: 0`, not its default of 24 MiB, since the reserve file holds no data and would count in the disk bytes and its write would land in a timed phase. The bench builds its inputs before the first call and checks the results after the last, so the calls run back to back. A read of a missing key looks up a key that falls between two stored keys. Numbers depend on the machine. To run them yourself, see [bench/README.md](../bench/README.md).

<!-- bench:table storage-calls -->
| Workload | IndexedDB | kv | |
| --- | ---: | ---: | ---: |
| Random writes, batches of 1,000 | 27.0k ops/s | 468k ops/s | 17× |
| Random point reads | 16.6k ops/s | 549k ops/s | 33× |
| Reads of missing keys | 17.2k ops/s | 1.34M ops/s | 78× |
| Full ordered scan | 401k ops/s | 3.12M ops/s | 7.8× |
| Seeks of 100 keys | 3.25k ops/s | 29.0k ops/s | 8.9× |
| Single put, awaited one at a time | 9.38k ops/s | 8.36k ops/s | 0.89× |
| Read-modify-write in one transaction | 0.179 ms | 0.128 ms | 1.4× |
| Every 8 KiB value in a fresh tab, 500 neighbouring keys a read | 56.3k ops/s | 146k ops/s | 2.6× |
| Every 8 KiB value in a fresh tab, 500 scattered keys a read | 66.2k ops/s | 141k ops/s | 2.1× |
| Opening the database in a fresh tab | 19.7 ms | 11.9 ms | 1.7× |
| The first read after that open | 0.225 ms | 1.11 ms | 0.20× |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M2 Pro, load average 1.6 to 3.3, commit 2e1aa450. Full results: [2026-12-22T08-32-37-apple-m2-pro](results/2026-12-22T08-32-37-apple-m2-pro.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The open of the last two rows reads the newest manifest and opens the runs while IndexedDB opens ([research note](research/open-path-round-trips.md#ahead-of-indexeddb-2026-11-26)).

The read-modify-writes are the YCSB F half of `kv/ycsb-a`, zipfian, timed one at a time. Over the whole mix, half of it reads, kv is ahead, at 15.4k against 10.4k ops/s. The two 8 KiB rows are `kv/large-values`: kv is faster whether a read asks for neighbouring keys or for keys scattered over the store. The bench also measures YCSB A's blind updates, seeks of 10 keys and batched deletes. This table has no row for them.

## Framework adapters

The framework adapters, each against the IndexedDB option its framework ships, at size `small`.

<!-- bench:table framework-adapters -->
| Framework | Workload | IndexedDB option | opfs-lsm | |
| --- | --- | ---: | ---: | ---: |
| TanStack DB | Open and load 91,000 rows | 848 ms | 147 ms | 5.8× |
| TanStack DB | Bulk insert, 99,999 rows in transactions of 1,000 | 12.5k rows/s | 147k rows/s | 12× |
| TanStack DB | Serial insert, one row per transaction | 4.94k rows/s | 7.22k rows/s | 1.5× |
| Yjs | Cold load of 500 notes, store open and check included | 234 ms | 72.0 ms | 3.3× |
| Yjs | Editing trace written in one burst, 25,700 updates with no yield between keystrokes | 2.11k edits/s | 112k edits/s | 53× |
| Automerge | Cold load of 500 notes, store open and check included | 363 ms | 251 ms | 1.4× |
| Automerge | Write 500 notes | 641 notes/s | 705 notes/s | 1.1× |

Medians of 5 runs per contender, in headless Chrome 159 on Apple M2 Pro, load average 1.3 to 3.6, commit 2e1aa450. Full results: [2026-12-22T08-48-29-apple-m2-pro](results/2026-12-22T08-48-29-apple-m2-pro.md).
<!-- /bench:table -->

The IndexedDB options are TanStack DB's `indexedDBCollectionOptions`, y-indexeddb and automerge-repo's `IndexedDBStorageAdapter`. Both TanStack DB collections run in eager mode, the default `syncMode`: a collection loads every row when it opens. `indexedDBCollectionOptions` has no on-demand mode. Opening a collection loads its 91,000 rows, so that row is a time and the others are rates. The Yjs editing trace is a burst: 25,700 updates written with no yield between keystrokes, so kv's group commit folds them into few writes while y-indexeddb commits one transaction per update. What an editor feels is one keystroke typed at 60 Hz, in the next table.

### Typing, then reopening

The editing-trace workloads write the trace's first 25,700 keystrokes, then type the last 300 at one per 60 Hz frame, one update each. A keystroke is timed from the edit to the end of the task after it: what persistence costs the main thread, not the time until the write is stored. Then they open the document cold in a fresh tab, once before kv settles and once after, at size `small`. A cold open is the whole phase: it opens the store, loads the document and checks its text. The last two columns are the IndexedDB option's time over kv's: below 1×, kv is slower.

<!-- bench:table typing-reopening -->
| | y-indexeddb | Yjs on kv | automerge-repo IndexedDB | Automerge on kv | Yjs, kv vs y-indexeddb | Automerge, kv vs IndexedDB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| One keystroke, main-thread time | 0.241 ms | 0.344 ms | 0.687 ms | 0.686 ms | 0.70× | 1.0× ‡ |
| Frames dropped over 300 keystrokes | 0 | 0 | 0 | 0 | | |
| Cold open before the settle | 17.5 ms | 22.4 ms | 67.6 ms | 71.1 ms | 0.78× | 0.95× |
| Cold open after the settle | 14.3 ms | 21.1 ms | 62.9 ms | 68.4 ms | 0.68× | 0.92× |

Medians of 5 runs per contender, in headless Chrome 159 on Apple M2 Pro, load average 1.3 to 2.8, commit 2e1aa450. Full results: [2026-12-22T08-48-29-apple-m2-pro](results/2026-12-22T08-48-29-apple-m2-pro.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level), or their medians tie or lean against what the runs show.
<!-- /bench:table -->

Yjs stores each update as it happens. automerge-repo saves a document at most every 100 ms (`saveDebounceRate`), so most Automerge keystrokes write nothing, and Automerge's own load of the document takes most of its cold open on both stores. On kv a cold open includes opening the database in the new tab: 14.6 ms before the settle and 12.8 ms after for Yjs, 12.8 ms and 9.13 ms for Automerge.

### On demand, against SQLite

In on-demand mode the comparison is TanStack DB's SQLite persistence, `@tanstack/browser-db-sqlite-persistence`, which runs wa-sqlite on OPFS in a dedicated WebWorker. Its adapter is patched to send `LIMIT` and equality on numbers to SQLite for filters made of equality and `in`, as [bench/README.md](../bench/README.md) describes. The page query filters with `gte` on `createdAt`, so SQLite still loads the owner's tail for it. Both collections hold 100,000 rows and load only what a query asks for.

<!-- bench:table on-demand-sqlite -->
| Workload | SQLite | opfs-lsm | |
| --- | ---: | ---: | ---: |
| Cold open | 47.2 ms | 15.9 ms | 3.0× |
| First query after a cold open, 6,250 rows | 86.1 ms | 97.2 ms | 0.89× |
| Warm query of one owner, 6,250 rows | 99.2k rows/s | 144k rows/s | 1.4× |
| 10 rows by id | 1.68k queries/s | 4.52k queries/s | 2.7× |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M2 Pro, load average 1.3 to 3.2, commit 2e1aa450. Full results: [2026-12-22T09-04-18-apple-m2-pro](results/2026-12-22T09-04-18-apple-m2-pro.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

[bench/README.md](../bench/README.md) lists every family and workload.

## Goal benchmarks

The tables above time storage calls. These time the questions an app's screens ask. A task tracker with 20,000 issues (about 19,600 left after deletes), 24,000 comments, 120 people, 24 projects and 30 labels is built from its history: an import, then sync batches that move issues between statuses and people, then a settle, then a bulk cancel of one project's backlog and single edits on top. The sync leaves a workspace in use: two thirds of the issues are closed, a quarter sit in the backlog, and each person has about two in progress. Each library replays the history through its own write API. It then answers each goal with its own query API and indexes, and every answer is checked against an oracle. [bench/README.md](../bench/README.md#goal-workloads) lists the goals, and [the research note](research/goal-driven-benchmarks.md) explains the method.

Each cell is cold / warm in ms: cold is the first call after opening the store in a fresh tab, warm repeats it. The last column is SQLite's time over docstore's, cold / warm: above 1×, docstore is faster. The two board rows time the 6 reads a project's board asks for as it opens: the issues per status, a page of each of the 4 open statuses and the open issues per person. The first row starts the 6 in one task and times to the last answer, and the second awaits each before it starts the next.

<!-- bench:table goals -->
| Goal | Dexie | SQLite on OPFS | docstore | docstore vs SQLite |
| --- | ---: | ---: | ---: | ---: |
| Issues per status in a project | 6.14 / 3.66 | 5.88 / 0.181 | 2.98 / 0.162 | 2.0× / 1.1× |
| First 50 backlog issues, with assignee and label names | 3.09 / 1.18 | 7.39 / 0.518 | 3.72 / 0.261 | 2.0× / 2.0× |
| The backlog a bulk cancel just emptied | 16.7 / 8.94 | 6.60 / 0.340 | 5.53 / 0.853 | 1.2× / 0.40× |
| Rows at 90% of a project's list | 14.9 / 7.48 | 6.70 / 0.384 | 5.54 / 0.428 | 1.2× / 0.90× ‡ |
| An issue with its comments and their authors | 2.32 / 0.405 | 6.60 / 0.271 | 3.15 / 0.114 | 2.1× / 2.4× |
| First 50 open issues by priority, with comment counts | 5.83 / 2.12 | 7.68 / 0.432 | 6.68 / 0.620 | 1.1× / 0.70× |
| First 50 open issues with a label | 20.2 / 11.8 | 10.5 / 1.62 | 5.44 / 0.401 | 1.9× / 4.0× |
| First 50 open issues assigned to a person | 5.51 / 2.19 | 8.18 / 0.577 | 4.39 / 0.356 | 1.9× / 1.6× |
| The 50 most recently updated issues | 3.16 / 1.41 | 7.12 / 0.790 | 3.81 / 0.477 | 1.9× / 1.7× |
| Open issues per person, top 10 | 8.61 / 3.88 | 7.38 / 0.328 | 4.32 / 0.406 | 1.7× / 0.81× |
| First 20 issues whose title contains a word | 12.5 / 5.84 | 6.43 / 0.324 | 4.47 / 0.363 | 1.4× / 0.89× |
| A project's board, 6 reads started together | 14.7 / 7.98 | 9.94 / 1.32 | 6.48 / 0.807 | 1.5× / 1.6× |
| The same 6 reads, one after the other | 16.9 / 8.88 | 10.3 / 1.39 | 6.52 / 0.801 | 1.6× / 1.7× |
| Opening the store in a fresh tab, before the backlog issues goal | 10.5 | 30.8 | 16.0 | 1.9× |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M2 Pro, load average 1.0 to 2.2, commit 2e1aa450. Full results: [2026-12-22T09-15-37-apple-m2-pro](results/2026-12-22T09-15-37-apple-m2-pro.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level), or their medians tie or lean against what the runs show.

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

<!-- bench:table writes -->
| Writes | Dexie | SQLite on OPFS | docstore | docstore vs SQLite |
| --- | ---: | ---: | ---: | ---: |
| Import, mean of 34 batches of up to 1,000 rows | 63.3 ms | 20.7 ms | 14.2 ms | 1.5× |
| Sync, mean of 751 batches of about 50 changes | 6.59 ms | 12.5 ms | 1.51 ms | 8.2× |
| One edit | 0.366 ms | 1.05 ms | 0.185 ms | 5.7× |
| Backlog canceled, 1,381 issues in one batch | 163 ms | 76.7 ms | 42.7 ms | 1.8× |
| The 50 latest issues, read again after every 10th sync batch | 1.36 ms | 0.537 ms | 0.336 ms | 1.6× |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M2 Pro, load average 1.0 to 2.2, commit 2e1aa450. Full results: [2026-12-22T09-15-37-apple-m2-pro](results/2026-12-22T09-15-37-apple-m2-pro.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The last row is a read: after every 10th sync batch, the 50 most recently updated issues are read again, as a list on screen would be.

Warm, docstore is faster than SQLite on 6 of the 11 goals, because a tab reads on its own main thread from its cache. SQLite is faster on 4, the emptied backlog, the open issues by priority, the open issues per person and the title search, and the runs do not separate the two on the deep window. Cold, docstore is faster than SQLite on all 11 goals. For the backlog issues, a person's issues and the recent issues, the index entries hold the fields of an issue card, so a fresh tab reads no issue document for them. On the other lists a fresh tab loads from OPFS each 32 KiB block its rows sit in, and the rows of one list are scattered over many blocks. The emptied backlog costs docstore the most: the deletes of the bulk cancel still sit above the settled runs, and the scan steps over each deleted entry until a compaction drops it. A deep window reads no document before it on docstore: `offset` [passes the index entries](design.md#reads) up to the window, and counts a whole block of them from the block index. IndexedDB keeps its cache in the browser process, which outlives the tab, so Dexie's cold column is a reload, not a browser restart. Once the schema exists, SQLite's open only reads `user_version`, which does not load the schema, so its first query in a fresh tab also reads the schema. SQLite commits wait for the disk (`synchronous=FULL`) where Dexie and docstore commit with Chrome's relaxed durability.

A board's 6 reads end sooner started together than one after the other on Dexie, by 1.1× cold and warm. On docstore the two medians are within 1%, cold (6.48 ms against 6.52 ms) and warm. On SQLite the board takes 9.94 ms together against 10.3 ms in turn cold, and 1.32 ms against 1.39 ms warm.

### At 200,000 issues

A larger workspace from the same simulation, against Dexie: 200,000 issues, 600 people, 120 projects and 60 labels. Its canceled backlog holds about 10,400 issues, which docstore writes in batches of 1,000 events, and those writes sit above the stored data when the goals run. Each cell is cold / warm in ms, as above. The last column is Dexie's time over docstore's: above 1×, docstore is faster.

<!-- bench:table goals-large -->
| Goal | Dexie | docstore | docstore vs Dexie |
| --- | ---: | ---: | ---: |
| Issues per status in a project | 13.2 / 10.9 | 2.63 / 0.188 | 5.0× / 58× |
| First 50 backlog issues, with assignee and label names | 4.19 / 1.30 | 2.89 / 0.242 | 1.5× / 5.4× |
| The backlog a bulk cancel just emptied | 119 / 107 | 4.95 / 1.52 | 24× / 70× |
| Rows at 90% of a project's list | 33.4 / 24.2 | 5.79 / 0.482 | 5.8× / 50× |
| An issue with its comments and their authors | 2.79 / 0.457 | 2.81 / 0.112 | 0.99× ‡ / 4.1× |
| First 50 open issues by priority, with comment counts | 10.3 / 4.15 | 6.66 / 0.565 | 1.6× / 7.3× |
| First 50 open issues with a label | 49.9 / 39.0 | 5.31 / 0.341 | 9.4× / 110× |
| First 50 open issues assigned to a person | 8.74 / 3.24 | 3.75 / 0.336 | 2.3× / 9.6× |
| The 50 most recently updated issues | 4.88 / 1.69 | 2.92 / 0.512 | 1.7× / 3.3× |
| Open issues per person, top 10 | 14.2 / 7.40 | 4.27 / 0.482 | 3.3× / 15× |
| First 20 issues whose title contains a word | 15.0 / 6.50 | 4.15 / 0.330 | 3.6× / 20× |
| A project's board, 6 reads started together | 23.3 / 14.3 | 6.21 / 0.848 | 3.8× / 17× |
| The same 6 reads, one after the other | 25.5 / 15.2 | 6.34 / 0.851 | 4.0× / 18× |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M2 Pro, load average 1.4 to 2.5, commit 2e1aa450. Full results: [2026-12-22T10-01-21-apple-m2-pro](results/2026-12-22T10-01-21-apple-m2-pro.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level), or their medians tie or lean against what the runs show.

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

Warm, docstore is faster than Dexie on all 11 goals, from 3.3× to 110×. Cold, it is faster on 10, and the runs do not separate the two on the issue with its comments. IndexedDB cannot put an array field, the issue's labels, in one index with other fields. So Dexie walks each open column of the project newest first, tests each issue's labels, and stops a walk after 50 matches, which reads more issues the rarer the label is. docstore's index holds the label, the project, the status and the update time, so it walks the entries of each open status newest first, together, and stops after 50 issues. Started together, the board's 6 reads end sooner than in turn on Dexie, by 1.1× cold and warm. On docstore the two medians are within 2% cold and 1% warm.

The writes that build this workspace: the import of the first 70% of the history, then 7,536 sync batches with no pause between them.

<!-- bench:table writes-large -->
| Writes | Dexie | docstore | docstore vs Dexie |
| --- | ---: | ---: | ---: |
| Import, mean of 310 batches of up to 1,000 rows | 87.0 ms | 21.5 ms | 4.0× |
| Sync, mean of 7,536 batches of about 50 changes | 13.3 ms | 3.39 ms | 3.9× |
| One edit | 0.946 ms | 0.226 ms | 4.2× |
| The 50 latest issues, read again after every 10th sync batch | 1.95 ms | 0.424 ms | 4.6× |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M2 Pro, load average 1.4 to 2.5, commit 2e1aa450. Full results: [2026-12-22T10-01-21-apple-m2-pro](results/2026-12-22T10-01-21-apple-m2-pro.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The whole replay runs at 20.4k changes a second on docstore against 5,281 on Dexie. It writes faster than kv compacts, so a few batches wait for a compaction step: the slowest 0.1% of docstore's sync batches take 836 ms or more, and its slowest took 1,209 ms, against 54.3 ms and 136 ms on Dexie. [The research note](research/compaction-file-waits.md) has what such a batch waits for.

### At 200,000 issues, against SQLite

The same 200,000-issue workspace against SQLite on OPFS, from the same runs. Each cell is cold / warm in ms, as above. The last column is SQLite's time over docstore's: above 1×, docstore is faster.

<!-- bench:table goals-large-sqlite -->
| Goal | SQLite on OPFS | docstore | docstore vs SQLite |
| --- | ---: | ---: | ---: |
| Issues per status in a project | 5.93 / 0.218 | 2.63 / 0.188 | 2.3× / 1.2× |
| First 50 backlog issues, with assignee and label names | 7.59 / 0.757 | 2.89 / 0.242 | 2.6× / 3.1× |
| The backlog a bulk cancel just emptied | 6.58 / 0.273 | 4.95 / 1.52 | 1.3× ‡ / 0.18× ‡ |
| Rows at 90% of a project's list | 6.82 / 0.472 | 5.79 / 0.482 | 1.2× / 0.98× ‡ |
| An issue with its comments and their authors | 6.56 / 0.282 | 2.81 / 0.112 | 2.3× / 2.5× |
| First 50 open issues by priority, with comment counts | 7.79 / 0.671 | 6.66 / 0.565 | 1.2× / 1.2× |
| First 50 open issues with a label | 14.2 / 4.45 | 5.31 / 0.341 | 2.7× / 13× |
| First 50 open issues assigned to a person | 8.30 / 0.808 | 3.75 / 0.336 | 2.2× / 2.4× |
| The 50 most recently updated issues | 7.14 / 0.814 | 2.92 / 0.512 | 2.4× / 1.6× |
| Open issues per person, top 10 | 7.44 / 0.336 | 4.27 / 0.482 | 1.7× / 0.70× |
| First 20 issues whose title contains a word | 6.55 / 0.337 | 4.15 / 0.330 | 1.6× / 1.0× ‡ |
| A project's board, 6 reads started together | 10.1 / 1.51 | 6.21 / 0.848 | 1.6× / 1.8× |
| The same 6 reads, one after the other | 10.7 / 1.62 | 6.34 / 0.851 | 1.7× / 1.9× |
| Opening the store in a fresh tab, before the backlog issues goal | 30.7 | 30.2 | 1.0× ‡ |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M2 Pro, load average 1.1 to 1.6, commit 2e1aa450. Full results: [2026-12-22T10-01-21-apple-m2-pro](results/2026-12-22T10-01-21-apple-m2-pro.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level), or their medians tie or lean against what the runs show.

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

<!-- bench:table writes-large-sqlite -->
| Writes | SQLite on OPFS | docstore | docstore vs SQLite |
| --- | ---: | ---: | ---: |
| Import, mean of 310 batches of up to 1,000 rows | 81.1 ms | 21.5 ms | 3.8× |
| Sync, mean of 7,536 batches of about 50 changes | 17.1 ms | 3.39 ms | 5.0× |
| One edit | 1.20 ms | 0.226 ms | 5.3× |
| The 50 latest issues, read again after every 10th sync batch | 0.621 ms | 0.424 ms | 1.5× |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M2 Pro, load average 1.1 to 1.6, commit 2e1aa450. Full results: [2026-12-22T10-01-21-apple-m2-pro](results/2026-12-22T10-01-21-apple-m2-pro.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

### TanStack DB live queries

The same workspace, written through TanStack DB collections of users, projects, labels and issues, with four screens as live queries: a project's backlog column, a project's open issues with a label, a person's open issues, and the 50 most recently updated issues. Each card has its assignee and label names. In a fresh tab the screens open one after another, as an app's would, each timed to its first answer; only the first starts cold. Then 751 sync batches of about 39 changes land, the first half with no screen open and the second half with all four open. Each batch is timed until it is stored and every open screen shows it. [bench/README.md](../bench/README.md#live-queries) describes the workload. Each cell is the mean per call or batch. The last column is SQLite's time over docstore's, both on demand.

<!-- bench:table live-queries -->
| | IndexedDB, eager | docstore, eager | docstore, on demand | SQLite, on demand | on demand, docstore vs SQLite |
| --- | ---: | ---: | ---: | ---: | ---: |
| Opening the collections in a fresh tab | 241 ms | 73.7 ms | 15.4 ms | 61.1 ms | 4.0× |
| First answer: a project's backlog column | 21.4 ms | 24.5 ms | 26.1 ms | 29.4 ms | 1.1× ‡ |
| First answer: open issues with a label | 14.0 ms | 14.2 ms | 9.86 ms | 14.0 ms | 1.4× |
| First answer: a person's open issues | 8.63 ms | 8.69 ms | 5.52 ms | 9.48 ms | 1.7× |
| First answer: the 50 latest issues | 3.19 ms | 3.28 ms | 5.75 ms | 8.51 ms | 1.5× |
| A sync batch, no screen open | 4.19 ms | 0.999 ms | 0.894 ms | 16.2 ms | 18× |
| A sync batch, four screens open | 7.28 ms | 4.16 ms | 4.71 ms | 40.8 ms | 8.7× |
| Frames dropped over 376 batches, screens open | 1 | 1.5 | 0 | 45 | |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M2 Pro, load average 1.9 to 3.6, commit 2e1aa450. Full results: [2026-12-22T09-10-55-apple-m2-pro](results/2026-12-22T09-10-55-apple-m2-pro.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level), or their medians tie or lean against what the runs show.

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The backlog column opens first, so it also starts the label list every screen shares, and the later screens find rows earlier joins loaded. Keeping four screens current adds about 3 ms to a batch on IndexedDB, 3 ms on eager docstore and 4 ms on docstore on demand. On SQLite it adds 25 ms, and each of its batches waits for the disk (`synchronous=FULL`, its default). With no screen open, no contender dropped a frame.

## Bundle size

Importing `@opfs-lsm/kv` adds **18.9 kB** of JavaScript to your main bundle (gzip, 50.1 kB raw). The SharedWorker, the read worker and the wasm engine are not in it. They load lazily, on the first `openDb`, and only when a page opens a database:

| | gzip | raw | loaded |
| --- | ---: | ---: | --- |
| Main-thread JS | 18.9 kB | 50.1 kB | at import |
| SharedWorker chunk | 14.1 kB | 38.9 kB | on the first `openDb` |
| Read worker chunk | 1.7 kB | 3.6 kB | on the first `openDb`, one worker per page |
| wasm engine | 6.0 kB | 12.9 kB | on the first `openDb`, one file for the tab and the SharedWorker |
| **Total after open** | **40.6 kB** | **105.5 kB** | |

For comparison, after open: docstore, with kv, is 56.2 kB gzip (34.4 kB at import), Dexie 31.0 kB, and SQLite on OPFS through wa-sqlite 571 kB, most of it a 1.1 MB wasm file. `y-indexeddb` adds 1.0 kB on top of Yjs. A page that imports kv but never opens a database never downloads the other 21.7 kB. Each file is compressed on its own (gzip -9), as a server sends it, and CI fails if the main-thread JS passes 19.1 kB gzip or the after-open brotli total passes its budget. To measure it yourself, run `pnpm bench:size`; see [bench/README.md](../bench/README.md#bundle-size).
