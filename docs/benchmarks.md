# Benchmarks

These tables compare opfs-lsm with the storage a web app would otherwise use: IndexedDB, the IndexedDB option of each framework, and SQLite on OPFS. [bench/README.md](../bench/README.md) describes each workload and how to run it. Every table ran on one Apple M5 Max from one commit, both named below each table. Runs differ in load, so compare numbers inside one table, not across two.

## Storage calls

Each workload holds 100,000 entries with 16-byte keys and 100-byte values, except the two 8 KiB rows, which hold 6,000 values of 8 KiB under 40-byte keys. The IndexedDB baseline is one object store with one transaction per batch of 1,000, and it calls `commit()` on each one. A rate is the operations over the time from the first storage call to the last, with the store open left out: the opens have their own rows. kv runs with `reserveBytes: 0`, not its default of 24 MiB, since the reserve file holds no data and would count in the disk bytes and its write would land in a timed phase. The bench builds its inputs before the first call and checks the results after the last, so the calls run back to back. A read of a missing key looks up a key that falls between two stored keys. Numbers depend on the machine. To run them yourself, see [bench/README.md](../bench/README.md).

<!-- bench:table storage-calls -->
| Workload | IndexedDB | kv | |
| --- | ---: | ---: | ---: |
| Random writes, batches of 1,000 | 42.7k ops/s | 714k ops/s | 17× |
| Random point reads | 21.1k ops/s | 831k ops/s | 39× |
| Reads of missing keys | 23.5k ops/s | 1.64M ops/s | 70× |
| Full ordered scan | 625k ops/s | 4.55M ops/s | 7.3× |
| Seeks of 100 keys | 4.62k ops/s | 41.9k ops/s | 9.1× |
| Single put, awaited one at a time | 13.5k ops/s | 13.3k ops/s | 0.98× ‡ |
| Read-modify-write in one transaction | 0.118 ms | 0.0897 ms | 1.3× |
| Every 8 KiB value in a fresh tab, 500 neighbouring keys a read | 90.7k ops/s | 211k ops/s | 2.3× |
| Every 8 KiB value in a fresh tab, 500 scattered keys a read | 102k ops/s | 202k ops/s | 2.0× |
| Opening the database in a fresh tab | 15.6 ms | 9.50 ms | 1.6× |
| The first read after that open | 0.223 ms | 0.988 ms | 0.23× |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M5 Max, load average 1.5 to 3.4, commit b2953395. Full results: [2026-12-11T20-33-18-apple-m5-max](results/2026-12-11T20-33-18-apple-m5-max.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level), or their medians tie or lean against what the runs show.

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The open of the last two rows reads the newest manifest and opens the runs while IndexedDB opens ([research note](research/open-path-round-trips.md#ahead-of-indexeddb-2026-11-26)).

The read-modify-writes are the YCSB F half of `kv/ycsb-a`, zipfian, timed one at a time. Over the whole mix, half of it reads, kv is ahead, at 23.1k against 15.9k ops/s. The two 8 KiB rows are `kv/large-values`: kv is faster whether a read asks for neighbouring keys or for keys scattered over the store. The bench also measures YCSB A's blind updates, seeks of 10 keys and batched deletes. This table has no row for them.

## Framework adapters

The framework adapters, each against the IndexedDB option its framework ships, at size `small`.

<!-- bench:table framework-adapters -->
| Framework | Workload | IndexedDB option | opfs-lsm | |
| --- | --- | ---: | ---: | ---: |
| TanStack DB | Open and load 91,000 rows | 616 ms | 101 ms | 6.1× |
| TanStack DB | Bulk insert, 99,999 rows in transactions of 1,000 | 20.5k rows/s | 210k rows/s | 10× |
| TanStack DB | Serial insert, one row per transaction | 7.45k rows/s | 10.2k rows/s | 1.4× |
| Yjs | Cold load of 500 notes, store open and check included | 140 ms | 48.4 ms | 2.9× |
| Yjs | Editing trace written in one burst, 25,700 updates with no yield between keystrokes | 1.95k edits/s | 172k edits/s | 88× |
| Automerge | Cold load of 500 notes, store open and check included | 254 ms | 181 ms | 1.4× |
| Automerge | Write 500 notes | 924 notes/s | 997 notes/s | 1.1× |

Medians of 5 runs per contender, in headless Chrome 159 on Apple M5 Max, load average 1.3 to 4.0, commit b2953395. Full results: [2026-12-11T18-20-59-apple-m5-max](results/2026-12-11T18-20-59-apple-m5-max.md).
<!-- /bench:table -->

The IndexedDB options are TanStack DB's `indexedDBCollectionOptions`, y-indexeddb and automerge-repo's `IndexedDBStorageAdapter`. Both TanStack DB collections run in eager mode, the default `syncMode`: a collection loads every row when it opens. `indexedDBCollectionOptions` has no on-demand mode. Opening a collection loads its 91,000 rows, so that row is a time and the others are rates. The Yjs editing trace is a burst: 25,700 updates written with no yield between keystrokes, so kv's group commit folds them into few writes while y-indexeddb commits one transaction per update. What an editor feels is one keystroke typed at 60 Hz, in the next table.

### Typing, then reopening

The editing-trace workloads write the trace's first 25,700 keystrokes, then type the last 300 at one per 60 Hz frame, one update each. A keystroke is timed from the edit to the end of the task after it: what persistence costs the main thread, not the time until the write is stored. Then they open the document cold in a fresh tab, once before kv settles and once after, at size `small`. A cold open is the whole phase: it opens the store, loads the document and checks its text. The last two columns are the IndexedDB option's time over kv's: below 1×, kv is slower.

<!-- bench:table typing-reopening -->
| | y-indexeddb | Yjs on kv | automerge-repo IndexedDB | Automerge on kv | Yjs, kv vs y-indexeddb | Automerge, kv vs IndexedDB |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| One keystroke, main-thread time | 0.139 ms | 0.189 ms | 0.325 ms | 0.340 ms | 0.74× | 0.96× ‡ |
| Frames dropped over 300 keystrokes | 0 | 0 | 0 | 0 | | |
| Cold open before the settle | 11.3 ms | 15.2 ms | 47.1 ms | 49.1 ms | 0.74× | 0.96× ‡ |
| Cold open after the settle | 11.3 ms | 15.8 ms | 47.0 ms | 50.2 ms | 0.72× | 0.94× ‡ |

Medians of 5 runs per contender, in headless Chrome 159 on Apple M5 Max, load average 1.3 to 4.0, commit b2953395. Full results: [2026-12-11T18-20-59-apple-m5-max](results/2026-12-11T18-20-59-apple-m5-max.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level), or their medians tie or lean against what the runs show.
<!-- /bench:table -->

Yjs stores each update as it happens. automerge-repo saves a document at most every 100 ms (`saveDebounceRate`), so most Automerge keystrokes write nothing, and Automerge's own load of the document takes most of its cold open on both stores. On kv a cold open includes opening the database in the new tab: 8.86 ms before the settle and 9.06 ms after for Yjs, 6.62 ms and 6.18 ms for Automerge.

### On demand, against SQLite

In on-demand mode the comparison is TanStack DB's SQLite persistence, `@tanstack/browser-db-sqlite-persistence`, which runs wa-sqlite on OPFS in a dedicated WebWorker. Its adapter is patched to send `LIMIT` and equality on numbers to SQLite for filters made of equality and `in`, as [bench/README.md](../bench/README.md) describes. The page query filters with `gte` on `createdAt`, so SQLite still loads the owner's tail for it. Both collections hold 100,000 rows and load only what a query asks for.

<!-- bench:table on-demand-sqlite -->
| Workload | SQLite | opfs-lsm | |
| --- | ---: | ---: | ---: |
| Cold open | 39.9 ms | 10.5 ms | 3.8× |
| First query after a cold open, 6,250 rows | 57.0 ms | 66.7 ms | 0.85× |
| Warm query of one owner, 6,250 rows | 148k rows/s | 223k rows/s | 1.5× |
| 10 rows by id | 2.37k queries/s | 6.30k queries/s | 2.7× |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M5 Max, load average 1.5 to 3.0, commit b2953395. Full results: [2026-12-11T18-35-06-apple-m5-max](results/2026-12-11T18-35-06-apple-m5-max.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

[bench/README.md](../bench/README.md) lists every family and workload.

## Goal benchmarks

The tables above time storage calls. These time the questions an app's screens ask. A task tracker with 20,000 issues (about 19,600 left after deletes), 24,000 comments, 120 people, 24 projects and 30 labels is built from its history: an import, then sync batches that move issues between statuses and people, then a settle, then a bulk cancel of one project's backlog and single edits on top. The sync leaves a workspace in use: two thirds of the issues are closed, a quarter sit in the backlog, and each person has about two in progress. Each library replays the history through its own write API. It then answers each goal with its own query API and indexes, and every answer is checked against an oracle. [bench/README.md](../bench/README.md#goal-workloads) lists the goals, and [the research note](research/goal-driven-benchmarks.md) explains the method.

Each cell is cold / warm in ms: cold is the first call after opening the store in a fresh tab, warm repeats it. The last column is SQLite's time over docstore's, cold / warm: above 1×, docstore is faster. The two board rows time the 6 reads a project's board asks for as it opens: the issues per status, a page of each of the 4 open statuses and the open issues per person. The first row starts the 6 in one task and times to the last answer, and the second awaits each before it starts the next.

<!-- bench:table goals -->
| Goal | Dexie | SQLite on OPFS | docstore | docstore vs SQLite |
| --- | ---: | ---: | ---: | ---: |
| Issues per status in a project | 4.69 / 2.63 | 4.15 / 0.146 | 2.31 / 0.133 | 1.8× / 1.1× ‡ |
| First 50 backlog issues, with assignee and label names | 2.28 / 0.808 | 5.29 / 0.373 | 2.97 / 0.177 | 1.8× / 2.1× |
| The backlog a bulk cancel just emptied | 12.3 / 7.01 | 4.71 / 0.210 | 4.25 / 0.693 | 1.1× ‡ / 0.30× |
| Rows at 90% of a project's list | 11.1 / 6.37 | 4.73 / 0.304 | 4.43 / 0.286 | 1.1× / 1.1× ‡ |
| An issue with its comments and their authors | 1.72 / 0.363 | 4.75 / 0.227 | 2.65 / 0.0857 | 1.8× / 2.6× |
| First 50 open issues by priority, with comment counts | 4.97 / 1.53 | 5.65 / 0.325 | 5.24 / 0.413 | 1.1× ‡ / 0.79× |
| First 50 open issues with a label | 15.0 / 9.26 | 7.63 / 1.19 | 4.21 / 0.291 | 1.8× / 4.1× |
| First 50 open issues assigned to a person | 4.06 / 1.63 | 5.78 / 0.422 | 3.39 / 0.219 | 1.7× / 1.9× |
| The 50 most recently updated issues | 2.07 / 0.980 | 5.30 / 0.582 | 3.14 / 0.348 | 1.7× / 1.7× |
| Open issues per person, top 10 | 6.13 / 2.88 | 5.21 / 0.247 | 3.44 / 0.282 | 1.5× / 0.88× |
| First 20 issues whose title contains a word | 9.11 / 4.58 | 4.59 / 0.259 | 3.47 / 0.262 | 1.3× / 0.99× ‡ |
| A project's board, 6 reads started together | 10.7 / 6.17 | 7.13 / 0.957 | 4.95 / 0.574 | 1.4× / 1.7× |
| The same 6 reads, one after the other | 12.7 / 6.97 | 7.52 / 1.05 | 5.10 / 0.531 | 1.5× / 2.0× |
| Opening the store in a fresh tab, before the backlog issues goal | 9.73 | 24.4 | 12.9 | 1.9× |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M5 Max, load average 1.0 to 2.4, commit b2953395. Full results: [2026-12-11T18-44-27-apple-m5-max](results/2026-12-11T18-44-27-apple-m5-max.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level), or their medians tie or lean against what the runs show.

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

<!-- bench:table writes -->
| Writes | Dexie | SQLite on OPFS | docstore | docstore vs SQLite |
| --- | ---: | ---: | ---: | ---: |
| Import, mean of 34 batches of up to 1,000 rows | 41.0 ms | 15.5 ms | 10.3 ms | 1.5× |
| Sync, mean of 751 batches of about 50 changes | 4.20 ms | 10.1 ms | 1.14 ms | 8.9× |
| One edit | 0.259 ms | 1.91 ms | 0.147 ms | 13× |
| Backlog canceled, 1,381 issues in one batch | 105 ms | 53.2 ms | 30.7 ms | 1.7× |
| The 50 latest issues, read again after every 10th sync batch | 0.870 ms | 0.412 ms | 0.261 ms | 1.6× |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M5 Max, load average 1.0 to 2.4, commit b2953395. Full results: [2026-12-11T18-44-27-apple-m5-max](results/2026-12-11T18-44-27-apple-m5-max.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The last row is a read: after every 10th sync batch, the 50 most recently updated issues are read again, as a list on screen would be.

Warm, docstore is faster than SQLite on 5 of the 11 goals, because a tab reads on its own main thread from its cache. SQLite is faster on 3, the emptied backlog, the open issues by priority and the open issues per person, and the runs do not separate the two on the issues per status, the deep window and the title search. Cold, docstore is faster than SQLite on 9 of the 11 goals, and the runs do not separate the two on the emptied backlog and the open issues by priority. Three of the 9 are the backlog issues, a person's issues and the recent issues: their index entries hold the fields of an issue card, so a fresh tab reads no issue document for them. On the other lists a fresh tab loads from OPFS each 32 KiB block its rows sit in, and the rows of one list are scattered over many blocks. The emptied backlog costs docstore the most: the deletes of the bulk cancel still sit above the settled runs, and the scan steps over each deleted entry until a compaction drops it. A deep window walks every index entry up to the window on docstore, whose index has no count to jump by: `offset` passes over them without copying a key or reading a document. IndexedDB keeps its cache in the browser process, which outlives the tab, so Dexie's cold column is a reload, not a browser restart. Once the schema exists, SQLite's open only reads `user_version`, which does not load the schema, so its first query in a fresh tab also reads the schema. SQLite commits wait for the disk (`synchronous=FULL`) where Dexie and docstore commit with Chrome's relaxed durability.

A board's 6 reads end sooner started together than one after the other on Dexie, cold and warm, by 1.2× and 1.1×. On docstore the two medians are 3% apart cold (4.95 ms against 5.10 ms) and 8% apart warm, since a warm read is work on the tab's main thread with nothing to wait for. On SQLite the board takes 7.13 ms together against 7.52 ms in turn cold, and 0.957 ms against 1.05 ms warm.

### At 200,000 issues

A larger workspace from the same simulation, against Dexie: 200,000 issues, 600 people, 120 projects and 60 labels. Its canceled backlog holds about 10,400 issues, which docstore writes in batches of 1,000 events, and those writes sit above the stored data when the goals run. Each cell is cold / warm in ms, as above. The last column is Dexie's time over docstore's: above 1×, docstore is faster.

<!-- bench:table goals-large -->
| Goal | Dexie | docstore | docstore vs Dexie |
| --- | ---: | ---: | ---: |
| Issues per status in a project | 8.61 / 6.50 | 1.86 / 0.118 | 4.6× / 55× |
| First 50 backlog issues, with assignee and label names | 3.08 / 0.890 | 2.20 / 0.162 | 1.4× / 5.5× |
| The backlog a bulk cancel just emptied | 92.3 / 81.7 | 5.32 / 1.44 | 17× / 57× |
| Rows at 90% of a project's list | 24.6 / 21.0 | 4.33 / 0.330 | 5.7× / 64× |
| An issue with its comments and their authors | 1.82 / 0.313 | 2.22 / 0.0842 | 0.82× ‡ / 3.7× |
| First 50 open issues by priority, with comment counts | 6.93 / 3.19 | 5.48 / 0.392 | 1.3× ‡ / 8.1× |
| First 50 open issues with a label | 40.6 / 28.5 | 3.98 / 0.250 | 10× / 110× |
| First 50 open issues assigned to a person | 6.15 / 2.17 | 2.89 / 0.229 | 2.1× / 9.5× |
| The 50 most recently updated issues | 1.93 / 0.916 | 2.36 / 0.364 | 0.82× ‡ / 2.5× |
| Open issues per person, top 10 | 9.67 / 5.92 | 3.15 / 0.345 | 3.1× / 17× |
| First 20 issues whose title contains a word | 10.6 / 5.98 | 3.18 / 0.216 | 3.3× / 28× |
| A project's board, 6 reads started together | 16.7 / 12.7 | 4.48 / 0.601 | 3.7× / 21× |
| The same 6 reads, one after the other | 18.0 / 13.1 | 4.78 / 0.577 | 3.8× / 23× |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M5 Max, load average 1.4 to 2.6, commit b2953395. Full results: [2026-12-11T19-29-04-apple-m5-max](results/2026-12-11T19-29-04-apple-m5-max.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level), or their medians tie or lean against what the runs show.

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

Warm, docstore is faster than Dexie on all 11 goals, from 2.5× to 110×. Cold, it is faster on 8, and the runs do not separate the two on the issue with its comments, the open issues by priority and the recent issues. IndexedDB cannot put an array field, the issue's labels, in one index with other fields. So Dexie walks each open column of the project newest first, tests each issue's labels, and stops a walk after 50 matches, which reads more issues the rarer the label is. docstore's index holds the label, the project, the status and the update time, so it walks the entries of each open status newest first, together, and stops after 50 issues. Started together, the board's 6 reads end sooner than in turn on both stores when cold, by 1.1× on each. Warm, the two medians are within 4% on both stores.

The writes that build this workspace: the import of the first 70% of the history, then 7,536 sync batches with no pause between them.

<!-- bench:table writes-large -->
| Writes | Dexie | docstore | docstore vs Dexie |
| --- | ---: | ---: | ---: |
| Import, mean of 310 batches of up to 1,000 rows | 58.8 ms | 15.5 ms | 3.8× |
| Sync, mean of 7,536 batches of about 50 changes | 9.81 ms | 2.49 ms | 3.9× |
| One edit | 0.599 ms | 0.216 ms | 2.8× |
| The 50 latest issues, read again after every 10th sync batch | 1.29 ms | 0.302 ms | 4.3× |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M5 Max, load average 1.4 to 2.6, commit b2953395. Full results: [2026-12-11T19-29-04-apple-m5-max](results/2026-12-11T19-29-04-apple-m5-max.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The whole replay runs at 27.8k changes a second on docstore against 7,286 on Dexie. It writes faster than kv compacts, so a few batches wait for a compaction step: the slowest 0.1% of docstore's sync batches take 606 ms or more, and its slowest took 937 ms, against 39.9 ms and 86.1 ms on Dexie. [The research note](research/compaction-file-waits.md) has what such a batch waits for.

### At 200,000 issues, against SQLite

The same 200,000-issue workspace against SQLite on OPFS, from the same runs. Each cell is cold / warm in ms, as above. The last column is SQLite's time over docstore's: above 1×, docstore is faster.

<!-- bench:table goals-large-sqlite -->
| Goal | SQLite on OPFS | docstore | docstore vs SQLite |
| --- | ---: | ---: | ---: |
| Issues per status in a project | 4.04 / 0.166 | 1.86 / 0.118 | 2.2× / 1.4× |
| First 50 backlog issues, with assignee and label names | 5.13 / 0.564 | 2.20 / 0.162 | 2.3× / 3.5× |
| The backlog a bulk cancel just emptied | 4.41 / 0.235 | 5.32 / 1.44 | 0.83× ‡ / 0.16× ‡ |
| Rows at 90% of a project's list | 4.64 / 0.360 | 4.33 / 0.330 | 1.1× ‡ / 1.1× ‡ |
| An issue with its comments and their authors | 4.42 / 0.230 | 2.22 / 0.0842 | 2.0× / 2.7× |
| First 50 open issues by priority, with comment counts | 5.36 / 0.523 | 5.48 / 0.392 | 0.98× ‡ / 1.3× |
| First 50 open issues with a label | 10.1 / 3.24 | 3.98 / 0.250 | 2.5× / 13× |
| First 50 open issues assigned to a person | 5.69 / 0.613 | 2.89 / 0.229 | 2.0× / 2.7× |
| The 50 most recently updated issues | 4.99 / 0.587 | 2.36 / 0.364 | 2.1× / 1.6× |
| Open issues per person, top 10 | 5.17 / 0.253 | 3.15 / 0.345 | 1.6× / 0.73× |
| First 20 issues whose title contains a word | 4.50 / 0.255 | 3.18 / 0.216 | 1.4× / 1.2× ‡ |
| A project's board, 6 reads started together | 7.21 / 1.14 | 4.48 / 0.601 | 1.6× / 1.9× |
| The same 6 reads, one after the other | 7.54 / 1.20 | 4.78 / 0.577 | 1.6× / 2.1× |
| Opening the store in a fresh tab, before the backlog issues goal | 21.0 | 20.4 | 1.0× ‡ |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M5 Max, load average 1.4 to 2.5, commit b2953395. Full results: [2026-12-11T19-29-04-apple-m5-max](results/2026-12-11T19-29-04-apple-m5-max.md).

‡ These runs do not separate the two contenders (rank-sum test, 5% level), or their medians tie or lean against what the runs show.

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

<!-- bench:table writes-large-sqlite -->
| Writes | SQLite on OPFS | docstore | docstore vs SQLite |
| --- | ---: | ---: | ---: |
| Import, mean of 310 batches of up to 1,000 rows | 64.3 ms | 15.5 ms | 4.2× |
| Sync, mean of 7,536 batches of about 50 changes | 14.7 ms | 2.49 ms | 5.9× |
| One edit | 2.79 ms | 0.216 ms | 13× |
| The 50 latest issues, read again after every 10th sync batch | 0.483 ms | 0.302 ms | 1.6× |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M5 Max, load average 1.4 to 2.5, commit b2953395. Full results: [2026-12-11T19-29-04-apple-m5-max](results/2026-12-11T19-29-04-apple-m5-max.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

### TanStack DB live queries

The same workspace, written through TanStack DB collections of users, projects, labels and issues, with four screens as live queries: a project's backlog column, a project's open issues with a label, a person's open issues, and the 50 most recently updated issues. Each card has its assignee and label names. In a fresh tab the screens open one after another, as an app's would, each timed to its first answer; only the first starts cold. Then 751 sync batches of about 39 changes land, the first half with no screen open and the second half with all four open. Each batch is timed until it is stored and every open screen shows it. [bench/README.md](../bench/README.md#live-queries) describes the workload. Each cell is the mean per call or batch. The last column is SQLite's time over docstore's, both on demand.

<!-- bench:table live-queries -->
| | IndexedDB, eager | docstore, eager | docstore, on demand | SQLite, on demand | on demand, docstore vs SQLite |
| --- | ---: | ---: | ---: | ---: | ---: |
| Opening the collections in a fresh tab | 159 ms | 50.0 ms | 8.58 ms | 46.7 ms | 5.4× |
| First answer: a project's backlog column | 15.1 ms | 17.7 ms | 18.6 ms | 21.1 ms | 1.1× |
| First answer: open issues with a label | 10.3 ms | 9.46 ms | 7.12 ms | 9.92 ms | 1.4× |
| First answer: a person's open issues | 6.45 ms | 6.15 ms | 3.92 ms | 6.85 ms | 1.7× |
| First answer: the 50 latest issues | 3.78 ms | 2.18 ms | 3.95 ms | 6.03 ms | 1.5× |
| A sync batch, no screen open | 2.65 ms | 0.711 ms | 0.644 ms | 12.5 ms | 19× |
| A sync batch, four screens open | 4.81 ms | 2.82 ms | 3.29 ms | 29.7 ms | 9.0× |
| Frames dropped over 376 batches, screens open | 0 | 0 | 0 | 13.5 | |

Medians of 4 runs per contender, in headless Chrome 159 on Apple M5 Max, load average 1.3 to 2.0, commit b2953395. Full results: [2026-12-11T18-40-41-apple-m5-max](results/2026-12-11T18-40-41-apple-m5-max.md).

No cell of fewer than 5 runs is checked for two clusters, so a median here can hide two states.
<!-- /bench:table -->

The backlog column opens first, so it also starts the label list every screen shares, and the later screens find rows earlier joins loaded. Keeping four screens current adds about 2 ms to a batch on IndexedDB, 2 ms on eager docstore and 3 ms on docstore on demand. On SQLite it adds 17 ms, and each of its batches waits for the disk (`synchronous=FULL`, its default). With no screen open, no contender dropped a frame.

## Bundle size

Importing `@opfs-lsm/kv` adds **19.0 kB** of JavaScript to your main bundle (gzip, 52.3 kB raw). The SharedWorker, the read worker and the wasm engine are not in it. They load lazily, on the first `openDb`, and only when a page opens a database:

| | gzip | raw | loaded |
| --- | ---: | ---: | --- |
| Main-thread JS | 19.0 kB | 52.3 kB | at import |
| SharedWorker chunk | 14.8 kB | 43.3 kB | on the first `openDb` |
| Read worker chunk | 1.5 kB | 3.1 kB | on the first `openDb`, one worker per page |
| wasm engine | 6.4 kB | 15.6 kB | on the first `openDb`, one file for the tab and the SharedWorker |
| **Total after open** | **41.7 kB** | **114.3 kB** | |

For comparison, after open: docstore, with kv, is 58.5 kB gzip (35.8 kB at import), Dexie 31.0 kB, and SQLite on OPFS through wa-sqlite 571 kB, most of it a 1.1 MB wasm file. `y-indexeddb` adds 1.0 kB on top of Yjs. A page that imports kv but never opens a database never downloads the other 22.7 kB. Each file is compressed on its own (gzip -9), as a server sends it, and CI fails if the main-thread JS passes 19.2 kB gzip or the after-open brotli total passes its budget. To measure it yourself, run `pnpm bench:size`; see [bench/README.md](../bench/README.md#bundle-size).
