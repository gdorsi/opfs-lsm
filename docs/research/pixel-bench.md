# kv against IndexedDB on a phone

Status: reference. On a Pixel 4a, kv wrote a random fill 5.1 times as fast as IndexedDB and read random keys 97 times as fast. It lost on single awaited puts, 709 against 986 a second, and on a cold open, 100 ms against 5.3 ms. Why the open is slow is in [phone-cold-open.md](phone-cold-open.md).

Date: 2026-12-02, at `7ee466a8`, on a Pixel 4a (8 cores, 6 GB of RAM) with LineageOS 23.2 (Android 16) and Chromium 160.0.8160.0, unlocked, driven over adb from a Mac with the tools in [`android-device-run/`](android-device-run/README.md).

The raw results are in [`docs/results/`](../results/), each a `.jsonl` and the `.md` report `bench/cli.ts` wrote, named by the run's start and `pixel-4a`. The first line of each report names the Mac that drove the run, an Apple M2 Pro, not the phone: the harness reads the host it runs on.

| file | command | result |
|---|---|---|
| [`2026-12-02T17-25-42-pixel-4a-smoke`](../results/2026-12-02T17-25-42-pixel-4a-smoke.md) | `bench/cli.ts smoke`, every workload of every family at 1,000 entries | pass, every read checked |
| [`2026-12-02T17-32-36-pixel-4a`](../results/2026-12-02T17-32-36-pixel-4a.md) | `bench/cli.ts run kv/ --size small --reps 1 --contenders kv` | pass, every read checked |
| [`2026-12-02T17-52-35-pixel-4a`](../results/2026-12-02T17-52-35-pixel-4a.md) | `bench/cli.ts run kv/fillrandom --size small --contenders kv,idb --reps 4` | 4 kv runs and 3 IndexedDB runs. One IndexedDB run ended when Chromium closed its devtools connection. |

## kv/fillrandom at 100,000 entries

Medians of the `17-52-35` runs, in operations a second unless the row says otherwise.

| phase | IndexedDB | kv | kv against IndexedDB |
|---|---:|---:|---:|
| single awaited puts (`fillsync`) | 986 | 709 | 0.72× |
| bursts of single puts (`putburst`) | 1,514 | 3,052 | 2.0× |
| random fill, batches of 1,000 (`fillrandom`) | 7,643 | 39.0k | 5.1× |
| random reads during compaction (`readrandom-unsettled`) | 1,077 | 66.9k | 62× |
| random reads (`readrandom`) | 1,072 | 104k | 97× |
| missing keys (`readmissing`) | 1,638 | 231k | 141× |
| cold open, median ms | 5.25 | 100.4 | 19× slower |
| first get after a cold open, median ms | 2.24 | 11.5 | 5.1× slower |
| random reads in a fresh tab (`readrandom-cold`) | 1,145 | 85.4k | 75× |
| random deletes (`deleterandom`) | 3,178 | 135k | 42× |
| pages over the deleted keys (`pagedeleted`) | 77.6 | 4,736 | 61× |

- **Each IndexedDB get is a call to the browser process,** a median 0.9 ms on this phone. kv's median get took under 10 µs.
- **kv's open waits for the worker that reads its runs,** about 35 ms to start on this phone. [phone-cold-open.md](phone-cold-open.md) has the timeline.
- **On disk kv held 12.3 MB against IndexedDB's 19.7 MB** for 11.6 MB of live data, both from `navigator.storage.estimate()`.

## kv alone, every kv workload at 100,000 entries

One run each, from the `17-32-36` run.

| workload | phase | result |
|---|---|---|
| `kv/fillseq` | ascending fill | 45.2k puts a second |
| | full scan | 729k entries a second |
| | random seeks of 10 keys | 26.4k seeks a second, p50 26 µs |
| `kv/large-values` | random fill of 8 KiB values | 1,633 puts a second |
| | every value read in a fresh tab | 20.3k gets a second |
| `kv/two-tabs` | a second tab's open | 86.5 ms |
| `kv/ycsb-a` | 50% reads, 50% updates, zipfian | 1,272 operations a second, p50 1.25 ms |
| `kv/compaction-memory` | 20 rounds into a 400,000-key pool | 30.1k puts a second, SharedWorker heap peak 13.0 MB |

## Not measured

- More than one run of each kv workload but `kv/fillrandom`, so the numbers of the `17-32-36` run carry no spread.
- Google Chrome from the Play Store, and a locked phone. [android-device-run.md](android-device-run.md) measured a locked phone 2.4 to 3.6 times slower.
