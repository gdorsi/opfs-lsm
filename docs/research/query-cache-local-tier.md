# A local tier in front of the query cache

Status: rejected. A bundle of small results in one localStorage entry (1 MiB, least recently used to IndexedDB) or one IndexedDB record is not faster than the shipped per-result IndexedDB layout, in either store. It has the results in hand 5 to 6 ms sooner on a cold tab, but the first render does not move, because the app chunk is what the page waits for, and the 1 MiB parse makes a reload 1.2 ms slower. One localStorage key per result (not asked for) beats the bundle on every number and is the only variant that could reopen, on a phone measurement. Desktop Chrome only. Safari and the phone did not run.

Date: 2026-12-05, on `13564755` plus the working tree (this note and the harness are one commit), Apple M5 Max with 36 GB, Chrome 158.0.8127.108, headless, Node 24.22.1. `uptime` load was 1.1 before and 1.2 after the first read run, 1.3 and 1.6 around the second, 1.3 and 1.7 around the writes.

## Question

[`@opfs-lsm/tanstack-query`](../../packages/tanstack-query/README.md) stores one IndexedDB record per result ([query-cache-engine.md](query-cache-engine.md)). Does a tier of small results in front of it restore a page faster: all results of at most 16 KiB of JSON in one localStorage entry of at most 1 MiB, the least recently used moved to IndexedDB on overflow? And does it matter whether the bundle lives in localStorage or in IndexedDB?

## Rule, written before the runs

The tier can only save the cold IndexedDB open (about 8 ms of an 11 to 14 ms cold restore in step 1), and only on pages whose results are all in the tier. Adopt it only if, on an all-small page, the cold restore beats per-result IndexedDB beyond the spread, a reload is not worse, and the synchronous parse of 1 MiB blocks the main thread a few ms at most. Bundling must also beat the unbundled control.

## Method

`node docs/research/query-cache-engine/tier.ts` (new files beside `compare.ts`; `--only read,write,race,quota`). Each configuration runs on an origin of its own, so no variant pays for another's localStorage. 20 rounds, the configurations rotating each round, a cold tab then a reload of it, as in step 1. Scripts come from the HTTP cache. Every read is compared with the seeded text: 0 wrong in 1,840 loads over two runs.

| variant | what a page does in its entry module |
|---|---|
| `idb` | the shipped read: the package's `open` and `read`, one transaction for the page's results |
| `idb-pkg` | control: the package's own `preload` and `restore` |
| `ls-bundle` | one `getItem` and one `JSON.parse` of `{ [slot]: [storedAt, data] }`, data as objects; slots it lacks come from IndexedDB |
| `ls-keys` | control: one localStorage key per small result, same threshold and cap |
| `idb-bundle` | one transaction reads one record (the bundle as JSON text), then the missing slots; `-obj` stores it as an object |
| `ls-bundle-late`, `-eager` | the import of the app chunk before the read; the IndexedDB open before the read |

The threshold is 16 KiB of JSON. The page list stays in localStorage, as the package writes it. The 20 results hydrate with `isInvalidated: true`, and 20 `QueryObserver`s mount after the 300 KB app chunk, as in step 1.

| workload | page | bundle |
|---|---|---|
| W1 | 20 results of 1 to 16 KB, 58 KB in all | full at 1 MiB (1,048,152 characters, 199 results) |
| W1b | the same | full at 64 KiB (22 results) |
| W1w | 20 results of 1 to 16 KB spread evenly, 110 KB | full at 1 MiB |
| W2 | the step-1 mix, 1 to 200 KB, 826 KB; 10 are small | only those 10 (49 KB) |
| W2f | the step-1 mix | full at 1 MiB, 10 results in IndexedDB |

Least recently used means least recently stored (`storedAt`, oldest first in the entry). Recency of reads would add a write per page load, which is the write measured below.

## Page loads

Medians in ms of run 1 (quartiles of the 20 rounds), from the entry module's start unless it says navigation start. `In hand` is the moment the 20 results are parsed, from the entry's own read. `Client` is when `hydrate` has put them in the client, which waits for the app chunk. A frame is 16.7 ms, so the frame moves in steps and is left to the raw report.

| W1, all small | cold in hand | cold client (from navigation) | reload client (from navigation) |
|---|---:|---:|---:|
| `idb` | 10.2 (9.2 to 10.4) | 32.9 (29.6 to 33.5) | 8.4 (8.1 to 8.7) |
| `idb-pkg` | n/a | 30.7 (27.7 to 34.0) | 8.5 (7.9 to 8.8) |
| `ls-bundle` | 4.4 (4.1 to 4.5) | 35.8 (31.7 to 36.5) | 9.5 (9.1 to 9.9) |
| `ls-bundle-late` | 4.2 (3.8 to 4.4) | 32.7 (29.2 to 36.3) | 9.6 (9.1 to 9.9) |
| `ls-keys` | 1.9 (1.8 to 2.0) | 31.4 (28.3 to 33.6) | 7.3 (7.1 to 7.9) |
| `idb-bundle` | 12.8 (12.1 to 13.0) | 36.1 (33.8 to 36.9) | 10.8 (10.3 to 10.9) |
| `idb-bundle-obj` | 13.0 (11.9 to 14.0) | 34.2 (30.9 to 37.3) | 11.1 (10.2 to 11.4) |

Per-round difference against `idb` of the same workload, ms: median (rounds the variant was faster), run 1; run 2. The unbundled rows are the control.

| variant − `idb` | cold in hand | cold client | reload client |
|---|---:|---:|---:|
| W1 `ls-bundle` | -5.7 (20/20); -5.8 (20/20) | 3.3 (3/20); 3.1 (5/20) | 1.2 (0/20); 1.2 (0/20) |
| W1 `ls-bundle-late` | -5.9 (20/20); -5.7 (20/20) | 1.6 (7/20); 3.0 (4/20) | 1.2 (2/20); 1.3 (0/20) |
| W1 `ls-keys` | -8.2 (20/20); -8.2 (20/20) | 0.1 (10/20); 1.1 (5/20) | -0.9 (19/20); -0.8 (19/20) |
| W1 `idb-bundle` | 2.6 (0/20); 2.5 (0/20) | 3.3 (2/20); 3.6 (6/20) | 2.1 (0/20); 2.1 (0/20) |
| W1 `idb-bundle-obj` | 3.5 (0/20); 3.6 (1/20) | 4.6 (6/20); 4.1 (4/20) | 2.5 (0/20); 2.5 (0/20) |
| W1b `ls-bundle` | -9.1 (20/20); -8.8 (20/20) | -0.2 (11/20); 0.1 (10/20) | -0.6 (18/20); -0.4 (16/20) |
| W1b `ls-keys` | -9.1 (20/20); -8.8 (20/20) | 0.1 (9/20); -0.1 (11/20) | -0.9 (17/20); -0.7 (17/20) |
| W1b `idb-bundle` | -0.1 (13/20); -0.1 (12/20) | 1.7 (8/20); -0.1 (11/20) | -0.1 (12/20); -0.1 (12/20) |
| W1w `ls-bundle` | -5.9 (20/20); -5.9 (20/20) | 2.7 (5/20); 1.5 (6/20) | 0.9 (3/20); 1.0 (2/20) |
| W1w `ls-keys` | -8.2 (20/20); -8.1 (20/20) | 0.0 (10/20); -0.6 (12/20) | -1.0 (19/20); -0.8 (16/20) |
| W2 `ls-bundle` | 0.0 (10/20); -0.3 (12/20) | 0.4 (9/20); 0.0 (10/20) | -0.3 (13/20); 0.0 (12/20) |
| W2 `ls-keys` | 0.1 (8/20); 0.0 (10/20) | 0.1 (10/20); 1.7 (9/20) | 0.0 (12/20); 0.2 (7/20) |
| W2f `ls-bundle` | 2.6 (0/20); 2.9 (0/20) | 2.2 (5/20); 2.7 (2/20) | 0.8 (3/20); 1.3 (1/20) |
| W2f `ls-bundle-eager` | 2.7 (0/20); 3.2 (0/20) | 2.3 (7/20); 3.8 (1/20) | 1.0 (3/20); 1.3 (1/20) |
| W2f `ls-keys` | 0.9 (7/20); 0.9 (3/20) | -0.4 (12/20); 0.4 (7/20) | -0.5 (14/20); -0.4 (13/20) |
| W2f `idb-bundle` | 2.4 (0/20); 2.5 (1/20) | 1.0 (6/20); 2.3 (7/20) | 2.4 (0/20); 2.4 (0/20) |

- **In hand, W1:** the bundle is 5.7 ms ahead, one key per result 8.2 ms. Both runs agree within 0.1 ms. The cold client and frame do not separate: the cold client gaps of `ls-keys` and `ls-bundle-late` are inside their spread (quartiles -2.0 to 2.1 and 0.0 to 4.3 across the two runs for `ls-keys`), and `ls-bundle` is 3 ms later in 15 to 17 of 20 rounds.
- **Reload:** in hand is level for the bundle (0.1 ms) and 1.6 ms ahead for `ls-keys` (20/20). The 1 MiB bundle's client is 1.2 ms later in 20 of 20 rounds in both runs, the 64 KiB bundle's 0.4 to 0.6 ms sooner (16 to 18 of 20).
- **Frame on a reload:** `ls-keys` and the 64 KiB bundle show the first frame at 7.8 to 8.2 ms against 13.5 to 14.2 ms for `idb` in 20 of 20 rounds. That is one vsync, caught because the client lands before 8 ms (7.3 to 7.8 against 8.4). A gain of 0.6 to 0.9 ms bought it; the 1 MiB bundle missed it.
- **Mixed page, W2:** nothing moves, as the rule's premise says. W2f, the full bundle with one non-small result among the 20: the bundle is 2.6 to 2.9 ms slower in hand, with 0 of 20 rounds faster in both runs. The parse comes first and the open waits behind it. Opening before the read (`-eager`) is 3.2 ms slower.
- **IndexedDB bundle:** slower than `idb` in W1 and W2f in hand (2.4 to 3.6 ms, 0 or 1 of 20 faster) and level only at 64 KiB.
- **Control:** `idb-pkg` and `idb` agree (client -0.2 and -0.8 ms, 12 and 11 of 20), so the harness's own `idb` is the shipped read.
- **Spread against gap:** the cold client and frame gaps are as wide as their quartiles. They were rerun once, as the two columns show. The in-hand and reload gaps repeat to 0.1 to 0.3 ms.

## What limits each cold number

Medians of run 2, ms from the navigation start, cold. `Entry` is the entry module's start (it varies 21 to 23 ms by configuration, so the table above counts from it).

| configuration | entry | tier read done | open | reads done | in hand | app chunk loaded | hydrated |
|---|---:|---:|---:|---:|---:|---:|---:|
| W1 `idb` | 22.2 |  | 31.8 | 32.4 | 32.6 | 31.5 | 33.0 |
| W1 `ls-bundle` | 22.2 | 26.5 |  |  | 26.6 | 34.8 | 35.3 |
| W1 `ls-bundle-late` | 21.4 | 25.7 |  |  | 25.8 | 33.8 | 34.3 |
| W1 `ls-keys` | 22.9 | 24.9 |  |  | 25.0 | 33.5 | 34.1 |
| W1 `idb-bundle` | 22.1 |  | 27.4 | 34.4 | 34.5 | 31.1 | 34.9 |
| W1b `ls-bundle` | 22.6 | 23.3 |  |  | 23.4 | 31.9 | 32.4 |
| W2f `idb` | 22.8 |  | 32.3 | 33.4 | 35.2 | 32.0 | 35.7 |
| W2f `ls-bundle` | 21.4 | 25.8 | 33.2 | 35.4 | 36.7 | 34.3 | 37.5 |

- **`idb` is idle, then late:** the open takes 9 ms from the end of the entry's synchronous part (22.8 to 31.8 ms) and overlaps the app chunk's fetch and evaluation. The 0.6 ms of reads and 0.2 ms of parse follow. The data lands at 32.6 ms, 1.1 ms after the app chunk (31.5), so `idb` is not waiting on its reads by much.
- **The tier turns idle time into main-thread time:** the data is in hand at 26.6 ms (bundle) or 25.0 ms (keys), 6 to 8 ms before the app chunk, which still arrives at 33.5 to 34.8 ms. That is 2 to 3.3 ms later than `idb`'s 31.5: the main thread spends 1.1 to 1.5 ms on the first localStorage access and 0.2 to 2.8 ms on the read before it can evaluate the chunk, and the open it replaces cost it nothing. Importing the chunk first (`-late`) recovers 1 ms. What the page waits for is the app chunk, which both variants reach at about the same time.
- **IndexedDB bundle:** the open takes 5 ms, the record read 4.5 ms (text) or 6.6 ms (object, a structured clone), the parse 2.5 ms. All of it is more than 20 small `get`s (0.6 ms).

## The synchronous block and the first localStorage access

Run 2, ms, median (quartiles). `Block` is `getItem` plus `JSON.parse` (the 20 `getItem` for `ls-keys`). `First access` is a `getItem` of a missing key, the first call of the page, with `idb` as the store at about 0 and the page list only.

| configuration | block, cold | block, reload | first access, cold | first access, reload |
|---|---:|---:|---:|---:|
| `idb`, no tier | none | none | 0.19 (0.19 to 0.19) | 0.05 (0.05 to 0.06) |
| `ls-bundle` 64 KiB (W1b) | 0.15 (0.13 to 0.15) | 0.13 (0.13 to 0.14) | 0.31 (0.30 to 0.31) | 0.05 (0.05 to 0.06) |
| `ls-bundle` 1 MiB (W1) | 2.82 (2.44 to 2.88) | 2.03 (1.84 to 2.08) | 1.14 (1.05 to 1.18) | 0.06 (0.05 to 0.06) |
| `ls-keys` 1 MiB (W1) | 0.18 (0.17 to 0.18) | 0.13 (0.13 to 0.14) | 1.47 (1.43 to 1.49) | 0.06 (0.05 to 0.06) |

- **Sync block:** 2.8 ms cold and 2.0 ms on a reload at 1 MiB, all of it `JSON.parse` (`getItem` is 0.03 ms). That passes "a few ms" and is 17% of a frame. The unbundled read is 0.18 ms.
- **First access:** Chrome loads an origin's whole localStorage map on the first call. A 1 MiB store makes that call 0.95 to 1.3 ms slower cold than the page-list-only store, and nothing slower on a reload. The page list already reads localStorage, so every page of an app with the tier pays it, including pages that read nothing from the tier.

## Writes

Median ms (quartiles), 5 tabs of 40 writes per row (10 for the 20), each variant on its full 1 MiB state, writer under a Web Lock for localStorage. `update` rewrites a stored result of 1 to 16 KB. `insert` stores a new 8 KB result: with the bundle at its cap it moved 1.3 results into IndexedDB per insert (`insert that moves` is those writes alone).

| variant | update | insert that moves results | 20 one after another | 20 in one write |
|---|---:|---:|---:|---:|
| `idb`: the shipped `apply` | 0.18 (0.16 to 0.20) | none | 3.51 (3.36 to 3.74) | n/a |
| `ls-bundle`: read-modify-write of the entry | 3.91 (3.83 to 4.02) | 4.03 (3.92 to 4.34) | 78.75 (77.76 to 82.86) | 3.89 (3.84 to 3.99) |
| `ls-keys`: `setItem` | 0.06 (0.05 to 0.07) | none | 1.40 (1.34 to 1.43) | n/a |
| `ls-keys` with the cap index | 0.11 (0.10 to 0.12) | 0.31 (0.29 to 0.35) | n/a | n/a |
| `idb-bundle`: record as text | 5.66 (5.55 to 5.82) | 5.76 (5.63 to 5.92) | 112.36 (110.47 to 115.10) | 5.61 (5.54 to 5.80) |
| `idb-bundle-obj`: record as object | 8.04 (7.77 to 8.58) | 8.01 (7.78 to 8.43) | 157.13 (155.63 to 161.09) | 7.79 (7.44 to 8.14) |

- **Limiter of `ls-bundle` (3.9 ms):** lock 0.47, `getItem` 0.03, `parse` 1.48, `stringify` 1.40, `setItem` 0.47. All but the lock runs synchronously on the main thread, 3.4 ms a write. An overflow adds 0.5 ms for the IndexedDB put of what it moves (lock held across it).
- **A page refetches its 20 results:** one write each is 79 ms of work, 22 times the shipped 3.5 ms. Writing the 20 in one read-modify-write is 3.9 ms but needs the persister to batch across queries, which the one-write-per-result persister does not.
- **`idb-bundle`:** the read (0.55 ms) and parse (1.5) match the localStorage entry, then the put of 1 MiB takes 2.2 ms and the commit 1.4. The object record spends 3.5 ms on the structured-clone read.
- **Not measured:** the bundle at 64 KiB (parse and `stringify` scale with size: inferred 0.2 ms), a write that checks the epoch inside an IndexedDB transaction as `apply` does, and durable writes.

## Cross-tab correctness

localStorage has no transactions, so a read-modify-write of the bundle is two calls with a gap. Two tabs ran it on a bundle of 200 results, 10 repetitions, each tab adding 100 results 1 ms apart (`--only race`; the tables are the last of four runs, whose ranges are given below).

| writer | results lost of 200 added, median (quartiles) | repetitions that lost any |
|---|---:|---:|
| no lock | 50 (30 to 61) | 10/10 |
| Web Lock around each read-modify-write | 81 (77 to 82) | 10/10 |
| the same lock, held 2 ms past each write | 0 (0 to 0) | 1/10 |

- **The lock makes it worse.** A write in tab A reaches tab B's `storage` event (where B's `getItem` sees it) 0.22 ms later (quartiles 0.21 to 0.25, max 0.41). The lock hands over faster than that, so B reads the old entry right after A releases. Holding the lock past the delay removed the loss in 9 of 10 repetitions here and in 10 of 10 in an earlier run. That is a timing bet, not a guarantee. Across the four runs, no lock lost 35 to 50 results and the plain lock 73 to 81. The cause (the lock outrunning the event) is inferred from these two numbers.
- **One localStorage key per result loses nothing** by this race unless two tabs write the same key, and a lost update there is the last-writer-wins the persister already accepts. It has no read-modify-write.

Sign-out: tab A deletes the bundle while tab B writes 150 results 1 ms apart. The guarantee wants 0 entries 400 ms later.

| protocol | entries left, median (quartiles) | repetitions with any |
|---|---:|---:|
| no lock | 136 (135 to 136) | 10/10 |
| Web Lock around each write and the delete | 127 (124 to 350) | 10/10 |
| Web Lock, and a new epoch key every write checks | 0 (0 to 0) | 0/10 |

- **What the guarantee needs:** a lock around every write and the clear is necessary and does not suffice (127 left). Adding an epoch the writer checks inside the lock gave 0 left here, and 1 of 10 repetitions left entries in each of two earlier runs of the same code (0 of 10 in a third). The epoch read can be as stale as the bundle read. IndexedDB's version (epoch check and write in one readwrite transaction: no write landed after the sign-out in step 1's 10 rounds) has no such window.

## Quota

Chrome stopped at 5,242,880 characters of keys and values, which is 10 MiB as UTF-16 (`--only quota`). A 1 MiB bundle of 1,048,576 characters is 20% of it, shared with everything else the origin stores in localStorage (the page list holds up to 50 pages). MDN's storage-quota page gives "5 MiB of local storage per origin" for browsers; Safari did not run, and whether it counts characters or UTF-16 bytes is not measured here (at 2 bytes a character the bundle would be 2 MiB, 40% of 5 MiB: inferred). `setItem` throws `QuotaExceededError`, which the bundle writer must handle as `apply` handles IndexedDB's.

## The phone

No device ran. Inferred from [phone-cold-open.md](phone-cold-open.md): a browser call costs 5 to 20 ms on the Pixel 4a against 0.3 to 0.9 ms on a Mac, and [pixel-bench.md](pixel-bench.md) puts an IndexedDB cold open at 5.3 ms in isolation. The IndexedDB open and read are about two browser calls, so the saving the tier can offer is 10 to 40 ms by call cost, against 8 ms here. The first localStorage access is one synchronous call the page list already makes. The parse of 1 MiB runs on cores several times slower than the M5's (a guess: 8 to 17 ms of blocked main thread). The app chunk is slower on a phone too, and it is what the first render waits for. If the open there exceeds the chunk's wait, `ls-keys` with a 64 KiB cap is the variant to try: 0.2 to 0.3 ms of first access, 0.18 ms of block, 0.06 ms a write.

## Against the rule

| criterion | `ls-bundle` 1 MiB | `idb-bundle` | `ls-keys` (control) |
|---|---|---|---|
| cold restore faster beyond the spread, all-small page | in hand 5.7 ms (20/20); client 3.3 ms later | 2.6 ms later in hand | in hand 8.2 ms (20/20); client level |
| a reload not worse | no: 1.2 ms later (0/20 faster) | no: 2.1 ms later | yes: 0.8 ms sooner (19/20) |
| sync block a few ms | 2.8 cold, 2.0 reload | n/a | 0.18 |
| beats the unbundled control | no, on every row and on writes (3.9 against 0.06 ms) | no | is the control |

The rule's last two lines fail the bundle in both stores, so the verdict is rejected. The 64 KiB bundle passes the first three rows (reload 0.4 to 0.6 ms sooner) and still loses to `ls-keys` on writes and first access, and its cold client does not move, so no bundle size changes the verdict. The threshold is not what decides it: W1w, a page of results spread over the whole 1 to 16 KB range, gives the same signs.

## Not run

- **Safari and Firefox,** a phone, a quiet machine: the numbers above are one headless Chrome on a shared Mac.
- **A real persister beside the read:** `scope()` opens IndexedDB for its clean-up sweep right after the entry module, so an app with the tier still pays the open soon after, off the first frame's path. Not modelled.
- **A browser restart:** the 2 s wait between tabs lets the browser process drop its cache of the origin, but the LevelDB behind localStorage is likely still in the file cache. A first launch of the day may read 1 MiB from disk.
- **Recency of reads:** the least-recently-used order here is by `storedAt`. Tracking reads costs one more read-modify-write per page load.
- **A larger or smaller app:** the app chunk (300 KB, about 9 ms after the entry) bounds the first render. A tiny app or a client navigation, where the chunk is already loaded, would show the 5.7 to 8.2 ms in hand directly. That case is not measured.
- **Writes at 64 KiB and the epoch check** inside the tier's write.

Raw rounds: `docs/research/query-cache-engine/results/<time>-tier/raw.json`, gitignored. `node docs/research/query-cache-engine/tier.ts --only read` prints the page-load tables again from a run (about 16 minutes), `--only write` the writes, `--only race,quota` the two-tab checks and the limit.
