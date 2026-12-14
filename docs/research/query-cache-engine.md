# Restoring 20 stored query results on a page load

Status: shipped. IndexedDB is the engine of [`@opfs-lsm/tanstack-query`](../../packages/tanstack-query/README.md). It was chosen for the build: cold it ties OPFS files within the spread, so the issue's tie rule applies, and it wins on a reload, writes, clean-up and sign-out. Step 1 of [#578](https://github.com/gdorsi/opfs-lsm/issues/578), desktop Chrome only. IndexedDB and OPFS files both restore faster than the kv persister, by 7 to 10 ms cold and 5 to 7 ms on a reload. Between IndexedDB and OPFS the gap is 1 to 3 ms, inside the cold spread. Safari 26 and the Pixel 4a did not run. The kv rows run `page/kv-persister.ts`, a copy of #577's persister: the package no longer uses kv.

Date: 2026-12-05, on `90c0d46e` plus the working tree (this note and the harness are one commit), Apple M5 Max with 36 GB, Chrome 158.0.8127.108, headless, Node 24.22.1. Other sessions shared the Mac: `uptime` load was 3.9 before and 4.4 after the first run, 4.7 and 2.9 around the second.

## Question

On a page load, how long until 20 stored results (JSON text of 1 KB to 200 KB, log-spaced, fixed seed, 826 KB in all) are parsed and in hand, from IndexedDB, from OPFS files read on the main thread, and through the kv persister of [#577](https://github.com/gdorsi/opfs-lsm/pull/577)? Does the choice change when the data reaches a `QueryClient` before the first render?

## Method

`node docs/research/query-cache-engine/run.ts` bundles the pages with Vite, seeds the 20 results in each layout of the issue's Design table, then runs every round over all configurations, the order rotating each round.

- **Cold:** a new tab, after the last one closed and every SharedWorker exited, 2 s later. **Warm:** a reload of that tab.
- **Time:** `performance.now()` in the page, which counts from the navigation start. Scripts come from the HTTP cache, as a returning visitor's do.
- **Preload variants** (IndexedDB and OPFS): `none` opens the store when the app asks, `early` opens it in the entry module with no page list, `list` starts the page list's reads in the entry module, `inline` starts the same reads from an inline `<script>` before the module. The app is a 300 KB chunk loaded with `import()`, so the reads overlap something.
- **kv:** `createQueryPersister`, `scope()`, then `cache.get` for each key, with the real dynamic import. `kv` is the database as the persister wrote it (all in the write-ahead log, no OPFS file), `kv-settled` after `settle()` (a run file in OPFS). `list` starts the reads in the entry module.
- **Checks:** every read is compared with the seeded text. 0 wrong reads in the 960 load samples of both runs and the first-render samples.
- **Chrome:** `bench/driver/chrome.ts` with `instrument: false` (new option): the memory sampler and the wasm hook pause every worker at its start, which a load must not do.

## Page load

Cold, in two runs of 20 rounds, and the reload of the second. Medians in ms, quartiles of the 20 rounds in the harness report.

| engine:preload | cold, run 1 | cold, run 2 | cold, from the entry module's start, run 2 | reload, run 2 |
|---|---:|---:|---:|---:|
| IndexedDB:none | 29.9 | 28.9 | 14.5 (13.7 to 15.2) | 7.9 (7.6 to 8.2) |
| IndexedDB:early | 26.7 | 26.8 | 10.9 (10.3 to 12.0) | 7.9 |
| IndexedDB:list | 24.4 | 27.7 | 11.1 (10.5 to 12.0) | 7.9 |
| IndexedDB:inline | 24.1 | 27.1 | 10.3 (9.9 to 11.1) | 8.0 |
| OPFS:none | 32.4 | 32.7 | 14.2 (13.1 to 14.6) | 9.4 (9.2 to 9.9) |
| OPFS:early | 31.1 | 32.9 | 13.7 (13.4 to 14.4) | 9.7 |
| OPFS:list | 30.8 | 28.3 | 12.4 (11.4 to 13.2) | 9.6 |
| OPFS:inline | 30.9 | 29.2 | 11.1 (10.4 to 11.9) | 9.4 |
| kv | 37.4 | 38.4 | 20.6 (19.4 to 21.3) | 15.0 (14.4 to 15.6) |
| kv, reads from the entry module | 38.6 | 38.9 | 20.5 (19.4 to 21.3) | 14.9 |
| kv-settled | 39.1 | 40.6 | 22.0 (20.6 to 22.4) | 16.2 |
| kv-settled, reads from the entry module | 36.0 | 40.6 | 21.4 (21.0 to 21.8) | 16.2 |

The cold quartiles from the navigation start span 5 to 10 ms in every row (for example 25.2 to 33.0 for IndexedDB:none), more than the gaps between engines. The spread is in when the entry module starts: 9 to 20 ms in two clusters (seen in the IndexedDB and kv rounds), before any engine code runs. That is inferred to be the new tab's renderer, not the engine, and counting from the entry module's start removes it (quartiles within 1 to 2 ms). Run 2 repeats run 1 within 5 ms in every row and keeps its order.

Per-round differences, a minus b, in ms with quartiles, and the rounds in which a was faster. Cold from the navigation start (run 2), cold from the entry module's start (run 2), reload (run 2):

| a - b | cold | cold, from entry | reload |
|---|---:|---:|---:|
| IndexedDB:none - OPFS:none | -3.2 (-9.2 to 4.1), 13 of 20 | 0.8 (-0.5 to 1.7), 9 of 20 | -1.7 (-1.8 to -1.1), 19 of 20 |
| IndexedDB:list - OPFS:list | -0.3 (-5.6 to 5.8), 12 of 20 | -0.7 (-2.1 to -0.4), 16 of 20 | -1.7 (-2.0 to -1.3), 20 of 20 |
| IndexedDB:none - kv | -6.7 (-12.8 to -5.4), 17 of 20 | -5.9 (-6.9 to -5.0), 20 of 20 | -7.0 (-7.5 to -6.5), 20 of 20 |
| OPFS:none - kv | -6.7 (-9.5 to -1.4), 16 of 20 | -6.5 (-7.0 to -4.6), 20 of 20 | -5.4 (-5.9 to -4.8), 20 of 20 |
| IndexedDB:list - kv, reads from the entry | -9.8 (-13.1 to -4.0), 19 of 20 | -9.1 (-9.8 to -8.2), 20 of 20 | -7.1 (-7.2 to -6.5), 20 of 20 |
| OPFS:list - kv, reads from the entry | -8.8 (-15.4 to -2.2), 18 of 20 | -7.9 (-9.3 to -6.9), 20 of 20 | -5.3 (-5.8 to -4.6), 20 of 20 |
| IndexedDB:list - IndexedDB:none | 0.9 (-6.9 to 3.6), 10 of 20 | -3.0 (-4.2 to -1.8), 20 of 20 | 0.0 (-0.4 to 0.4), 10 of 20 |
| OPFS:list - OPFS:none | -2.9 (-6.2 to 4.1), 13 of 20 | -1.7 (-2.4 to -0.6), 17 of 20 | 0.0 (-0.2 to 0.9), 11 of 20 |
| IndexedDB:inline - IndexedDB:list | 0.6 (-5.0 to 4.3), 10 of 20 | -0.6 (-1.9 to -0.1), 16 of 20 | 0.2 (-0.1 to 0.3), 8 of 20 |
| OPFS:inline - OPFS:list | 0.8 (-1.7 to 5.1), 9 of 20 | -0.9 (-2.2 to 0.0), 16 of 20 | -0.2 (-0.7 to 0.4), 12 of 20 |

- **Engine:** both file engines beat kv in every row. IndexedDB beats OPFS on a reload in 19 to 20 of 20 rounds by 1.3 to 1.7 ms. Cold, the gap is inside the spread from the navigation start, and 0.4 to 2.6 ms from the entry module's start in run 2 (1.4 to 4.3 in run 1), in IndexedDB's favour except `none`.
- **Preload:** from the entry module's start, a page list or an early open saves 3 ms cold for IndexedDB, 1.7 ms (`list`) for OPFS and nothing for OPFS `early`, and nothing on a reload. From the navigation start no variant separates from `none` in either run (quartiles cross zero). The inline script gains under 1 ms over the entry module. Inferred: the open's callback waits for the main thread to finish evaluating the app chunk (store open 24.9 ms, app code loaded 24.8 ms), so an earlier start only helps up to that point.
- **kv:** reads from the entry module change nothing (+0.3 ms, 7 of 20). `scope()` already opens the database for its clean-up sweep, so kv opens at the entry module in both variants. A settled database is 1.2 ms slower cold and 1.0 ms on a reload (4 and 3 of 20 rounds faster).

## What limits each number

Medians of run 2, ms from the navigation start, cold.

| engine:preload | entry module | page list read | store open | reads done | parsed |
|---|---:|---:|---:|---:|---:|
| IndexedDB:list | 16.6 | 16.9 | 24.9 | 26.0 | 27.7 |
| OPFS:list | 15.8 | 16.0 | 22.1 | 26.0 | 28.3 |

| kv | entry module | kv import starts | kv chunk loaded | db opened | parsed |
|---|---:|---:|---:|---:|---:|
| `none` | 18.6 | 18.8 | 21.5 | 34.8 | 38.4 |

- **IndexedDB:** the open, 8 ms cold, then 1 ms for the reads and 2 ms of `JSON.parse` for 826 KB. On a reload, 3.3 ms from the entry module in all.
- **OPFS:** the walk (root, `qc`, the scope folder) takes 6 ms, 2 ms less than the IndexedDB open, but 20 `getFile` and `text()` calls take 4 ms against 1 ms for the transaction. 4.9 ms on a reload.
- **kv:** 3 ms to fetch the 77 KB chunk, 13 ms to open, 4 ms to read. `bench/probes/open-paired.ts` (100,000 entries, 12 rounds) puts an open at 8.5 ms in isolation: `worker start` 3.5 ms and the IndexedDB open 4.5 ms run in parallel, the run files open in 1.3 ms, and `WebAssembly.compile` takes 0.2 ms. So the cost is two browser round trips (worker, IndexedDB) and the chain after them, not the wasm.
- **Not the lookup:** the reads are 1 to 4 ms in all three. Startup dominates, as the issue expected for kv, and for the other two it is the store's open.

## First render

A `QueryClient` with 20 `QueryObserver`s, the app mounting after its chunk loaded, a fetch that answers 400 ms later with something no seeded result equals (so a result that did not come from the store shows as wrong; 0 wrong). `persister` reads the store inside each query's fetch. `restore` starts the page list's reads in the entry module, waits at most 50 ms, then calls `hydrate` with `isInvalidated: true`; it never timed out (0 of 20 in every row). Run 2, medians in ms from the navigation start. A frame is 16.7 ms, so the frame column moves in steps.

| | cold: mounts | cold: all 20 in the client | cold: frame with all 20 | cold: results in the first render | reload: all 20 in the client | reload: results in the first render |
|---|---:|---:|---:|---:|---:|---:|
| IndexedDB, persister | 27.1 | 36.5 | 41.0 | 0 of 20 | 8.2 | 0 of 20 |
| IndexedDB, restore | 31.6 | 32.2 | 33.9 | 20 of 20 | 8.2 | 20 of 20 |
| OPFS, persister | 28.9 | 36.3 | 46.3 | 0 of 20 | 9.7 | 0 of 20 |
| OPFS, restore | 31.4 | 32.1 | 33.7 | 20 of 20 | 9.9 | 20 of 20 |
| kv, persister | 28.5 | 43.0 | 46.8 | 0 of 20 | 14.1 | 0 of 20 |
| kv, restore | 42.2 | 42.7 | 45.4 | 20 of 20 | 15.2 | 20 of 20 |

- **Restore gives the first render its data, on any engine:** 20 of 20 at mount against 0 of 20 with the persister alone. That is the gain, more than the milliseconds.
- **It also brings the data earlier cold, on the fast engines:** the frame with all 20 comes 7.1 ms (-8.0 to -3.3) sooner for IndexedDB and 13.4 ms (-14.8 to -2.7) for OPFS. For kv, 1.0 ms sooner (-2.8 to 1.6): kv's reads end at 42 ms, so the mount waits for them.
- **On a reload,** the data reaches the client at the same time (8.2 against 8.2 ms for IndexedDB), and the restore's frame lands one frame later in some rounds, because the mount waited for the reads. The gain there is only the first render's content.
- **Engines under restore:** IndexedDB and OPFS reach the frame within 0.6 ms of each other cold (0.6, -2.8 to 6.9). Against kv's persister, IndexedDB's restore is 12.9 ms ahead (-14.0 to -6.3) and OPFS's 12.9 ms (-15.6 to -7.8); kv's own restore shows the frame at 45.4 ms, 11.5 ms after theirs.

## Writes, clean-up, parallel reads, sign-out

One run, 10 rounds (3 rounds of the 10,000-result clean-up). `node docs/research/query-cache-engine/run.ts --only secondary`.

| One write per result, median ms (quartiles) | under 10 KB | 10 to 100 KB | over 100 KB | all 20 in a row |
|---|---:|---:|---:|---:|
| IndexedDB `put`, readwrite transaction checking `epoch` | 0.20 (0.19 to 0.26) | 0.26 (0.22 to 0.30) | 0.39 (0.35 to 0.43) | 5.2 (4.9 to 7.2) |
| OPFS `createWritable`, `write`, `close` | 0.71 (0.61 to 0.85) | 0.64 (0.60 to 0.69) | 0.70 (0.67 to 0.73) | 15.7 (12.6 to 15.9) |
| kv persister `set` | 0.12 (0.11 to 0.14) | 0.26 (0.19 to 0.37) | 0.76 (0.63 to 1.01) | 6.1 (5.6 to 6.6) |

| Clean-up: read every `storedAt`, delete the oldest 40%, ms | total | read | delete | runs |
|---|---:|---:|---:|---:|
| 1,000 results, IndexedDB | 24 (23 to 27) | 2 | 22 | 5 |
| 1,000 results, OPFS | 54 (53 to 55) | 20 | 34 | 5 |
| 10,000 results, IndexedDB | 334 (331 to 338) | 19 | 315 | 3 |
| 10,000 results, OPFS | 784 (562 to 786) | 195 | 588 | 3 |

| 20 OPFS reads on an open folder handle | median ms (quartiles) |
|---|---:|
| together, `Promise.all` | 1.49 (1.43 to 1.63) |
| one after another | 5.85 (5.68 to 6.08) |

| Sign-out while another tab writes 20 KB in four loops, 10 rounds each | sign-out ms | delete retries | writes that landed after it | results left, at once and 400 ms later |
|---|---:|---:|---:|---:|
| IndexedDB: new epoch and `clear()` in one transaction | 1.3 (1.2 to 1.4) | 0 | 0 | 0 and 0 |
| OPFS: new epoch in localStorage, delete the folder, retry | 5.3 (4.7 to 5.4) | 1 (max 1) | 0 | 0 and 0 |

- **Writes:** limited by the call, not the bytes, for IndexedDB and OPFS (0.2 to 0.4 ms against 0.6 to 0.7 ms, flat in size). kv `set` grows with size, since it posts the bytes to the SharedWorker.
- **Clean-up:** IndexedDB's read of `t` is one request (19 ms for 10,000), OPFS needs a `getFile` per file (195 ms). Deletes dominate IndexedDB (315 ms for 8,000 `delete` calls in one transaction) and OPFS (588 ms, one of the three runs 370 ms). The harness runs both in blocks of 100 calls in flight.
- **Parallel reads:** 20 reads in flight take 1.5 ms, one after another 5.9 ms, 4 times.
- **Sign-out:** no write landed after it in either engine in 10 rounds. IndexedDB's writers found the new epoch and wrote nothing 93,292 times. OPFS needed one `removeEntry` retry (`NoModificationAllowedError` 8 times, from a writable still open); the 16 `TypeError`s are writes the storage event aborted. The OPFS writer read `qc.dir` before each write, as the design needs: without that check a writer would keep opening writables and starve the delete.

## The shipped package against #577

`node docs/research/query-cache-engine/compare.ts`, on `31ce2956`, 20 rounds, the same 20 results. Each page uses the package as an app does: 20 `QueryObserver`s mount after the 300 KB app chunk. `restore` waits at most 50 ms. Every result was the seeded one and reached the client before the 400 ms network answer.

| ms from navigation start, median (quartiles) | kv persister (#577) | IndexedDB persister | IndexedDB, `preload` + `restore` |
|---|---:|---:|---:|
| Cold: all 20 in the client | 41.8 (35.3 to 44.5) | 37.2 (31.0 to 39.7) | 29.4 (26.2 to 33.5) |
| Cold: frame showing all 20 | 43.5 (40.0 to 46.4) | 40.0 (36.6 to 46.3) | 34.1 (29.3 to 37.8) |
| Reload: all 20 in the client | 15.2 (14.2 to 16.0) | 8.9 (8.4 to 9.0) | 8.3 (8.1 to 8.5) |
| Reload: frame showing all 20 | 20.9 (15.0 to 27.8) | 11.5 (11.3 to 11.9) | 11.4 (8.8 to 11.7) |
| Results in the first frame | 0 of 20 | 0 of 20 | 20 of 20 |

| Per-round difference against kv, frame showing all 20 | cold | reload |
|---|---:|---:|
| IndexedDB persister | −0.4 (−7.3 to 4.2), 12 of 20 faster | −4.7 (−16.2 to −2.9), 20 of 20 |
| IndexedDB, `preload` + `restore` | −11.3 (−15.1 to −2.5), 18 of 20 | −6.5 (−16.3 to −3.6), 20 of 20 |

- Cold, the persister alone gets its data in sooner (−5.0 ms, 15 of 20), but the frame that shows it comes within the spread of kv's. `preload` + `restore` is what moves the cold frame.
- `uptime` load was 2.4 before and 3.2 after.

## Tried on the package after it shipped

From [#596](https://github.com/gdorsi/opfs-lsm/pull/596), 2026-12-09 and 2026-12-10, Apple M2 Pro, Chrome 158, 30 alternating rounds for writes.

| Change | Result | Verdict |
|---|---|---|
| The results waiting for idle stored in one transaction, not one each | 20 `cache.set` (826 KB): 5.9 ms (4.5 to 7.7) against 13.5 (10.9 to 15.9), faster in 30 of 30 | shipped |
| One read transaction for queries that start together, and the open at `createQueryPersister` | Cold, persister alone, all 20 in the client: 44.0 ms against 44.4, A/A 44.0 | dropped |
| `JSON.parse` in `preload` while the app chunk loads | `restore` ends 5.2 ms after the app chunk, against 5.0 | dropped |

A restore is now the IndexedDB open, whose callback waits for the app chunk to finish evaluating, then the 1 ms read and the 2 ms parse. Not tried: one record per result in place of `r` and `t` drops 20 of the 40 gets in that 1 ms transaction, which is inside the spread (inferred). The next gains are on the phone and in Safari, which have not run.

## Not run

- **Safari 26:** `--browser safari` drives `/usr/bin/safaridriver`, and Safari refused the session: "You must enable 'Allow remote automation' in the Developer section of Safari Settings". With it on, run `node docs/research/query-cache-engine/run.ts --browser safari`. The Safari path is untested beyond that refusal.
- **Pixel 4a:** no phone was attached. With one attached and its browser installed ([android-device-run](android-device-run/README.md)):

```sh
export ANDROID_SERIAL=<serial> ANDROID_CLEAR=1 BENCH_CACHE=1
CHROME_PATH=$PWD/docs/research/android-device-run/android-chrome.mjs node docs/research/query-cache-engine/run.ts
```

The issue's choice rests on the phone ([phone-cold-open.md](phone-cold-open.md): 5 to 20 ms a browser call). This desktop run cannot settle it: there the open dominates IndexedDB and the reads dominate OPFS, and the phone's call cost multiplies both.

## What the numbers do not say

- **One machine, headless:** a fast desktop with a spare renderer. Gaps of 1 to 3 ms may be tens of ms on a phone.
- **The app is a stand-in:** a 300 KB chunk, no framework. A larger app gives a preload more to overlap and `list`, `early` and `inline` more to gain.
- **kv state:** the persister's writes stayed in the write-ahead log (`files: 0`); the settled copy has one run file. A database with years of results sits between.
- **Writes are not durable here:** IndexedDB used its default durability, and no write was timed to disk.
- **The 50 ms restore timeout** never fired, so what a timeout loses is not measured.

Raw rounds: `docs/research/query-cache-engine/results/<time>/raw.json`, gitignored. `run.ts --report <dir>` prints the load and first-render tables again from one.
