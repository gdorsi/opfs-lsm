# A cold open on a phone

Status: shipped. The read worker starts before the open lock is requested, and looks up `opfs-lsm/` as it starts
([Where code runs](../design.md#where-code-runs)). Handing it the tab's database folder, reading the manifest copy a round
trip sooner and one folder level fewer were rejected. IndexedDB and OPFS slow each other a little, and overlapping them
still wins.

Date: 2026-12-02, at `57620b16`, on a Pixel 4a with LineageOS 23.2 (Android 16) and Chromium 160.0.8160.0, driven over adb
from a Mac ([android-device-run.md](android-device-run.md)). Scripts came from the HTTP cache (`BENCH_CACHE=1`) unless a
section says otherwise.

## Question

In `kv/fillrandom` at size `small` on the phone, kv opened a database in a fresh tab in 100 ms, against 5.3 ms for
IndexedDB. On an Apple M5 Max the two were within 2 ms of each other. Where do the 100 ms go?

## Verdict

The open waited on calls to the browser process, not on the CPU. Each call took 5 to 20 ms on the phone, against 0.3 to
0.9 ms on a Mac. The last step of the chain was the read worker: the tab cannot open a run until its worker has started,
and a module worker takes about 35 ms to start on this phone. The worker started only once the open lock was granted.

| change | per-round difference, 20 rounds (quartiles) | kept |
|---|---|---|
| the read worker starts before the open lock, and looks up `opfs-lsm/` as it starts | −9.8 ms (−17.2 to −1.3), median open 97.6 → 86.7 ms | yes, 40 gzip bytes at import |
| the start before the lock alone, the worker walking from the root at its first open | −1.8 ms (−10.8 to +2.7) | as part of the row above |
| the tab posting its database folder to the worker, alone | −6.4 ms (−11.4 to +2.3) | no, 36 gzip bytes at import |
| the start before the lock with the tab's database folder | −14.3 ms (−20.7 to −2.2), median open 98.8 → 83.1 ms | no, the row above's bytes plus 36 |
| the manifest copy read beside the generation, one IndexedDB round sooner | +0.7 ms (−4.2 to +6.5) | no |
| database folders in the OPFS root, no `opfs-lsm/` above them | +2.5 ms (−8.7 to +8.7) | no |

The kept change needs both halves: a worker started early still walked from the OPFS root once the first open asked, and
that walk then ended the open. On an Apple M2 Pro it measured −1.2 ms a round (quartiles −2.1 to +0.2, 30 rounds),
median open 11.3 → 10.1 ms.

Each change was measured with `bench/probes/open-paired.ts`, its build against the one before it, with the order
rotated each round. A round opens each build's database once in a fresh tab and times the open.

## Where the time went

One open before the change, with the timeline of `open-paired.ts`, ms from the call:

| step | start | end |
|---|---:|---:|
| `getDirectory`, then the folders `opfs-lsm`, the database's and `m` | 4 | 36 |
| IndexedDB open, then two rounds of `meta` reads, then the manifest copy | 20 | 55 |
| the manifest file: handle, `getFile`, `arrayBuffer` | 47 | 70 |
| the read worker opens the 4 runs: its own `getDirectory` and folders, the run locks, the handles, `createSyncAccessHandle` | 64 | 85 |

A CPU profile of the phase (`bench/probes/cpu-profile.ts kv/fillrandom coldopen`) showed the tab idle most of the open.
Its busiest bursts, at 6 to 10 ms under the profiler, were starting the two workers, decoding the `meta` rows and decoding
the manifest.

## A worker's start

`bench/probes/worker-start.ts` starts a module worker that imports one module, in a fresh tab, and times its first
answer. Medians of 12 rounds:

| script | first answer |
|---|---:|
| served with `no-store` over the adb tunnel | 79 ms |
| from the HTTP cache | 37 ms |
| from a blob URL | 30 to 34 ms |

The harness serves every file with `no-store`, so on the phone each fresh tab fetched the worker's modules again, at
about 20 ms a file over USB. `BENCH_CACHE=1` makes it serve them for the cache, as a returning visitor's page loads
them. The open measured the same either way before the change (95 against 96 to 100 ms), since the worker's start then
overlapped the IndexedDB reads.

With the worker started before the open lock, its start overlaps the lock request, the folder lookups and IndexedDB's
open. The worker looks up `opfs-lsm/` as it starts and each folder once under its parent, so a run open costs the
database and level folders once, then its lock, its handle and its sync access handle.

## Rejected

**The manifest copy a round trip sooner.** The open read `meta.manifest` only after it knew the generation. Reading it in
the first round brought the copy from 55 to 43 ms in the timeline. The open did not change, because the worker was not
ready to open the runs before about 60 ms.

**One folder level fewer.** With each database folder in the OPFS root, the tab's lookups ended one call sooner. The open
did not change: as on a Mac ([open-path-round-trips.md](open-path-round-trips.md)), the folder lookups run while IndexedDB
opens, and the runs wait for IndexedDB.

## IndexedDB beside OPFS

`bench/probes/open-contention.ts` times, in a fresh tab, the OPFS walk of an open (root, three folders, a listing, a file
read), an IndexedDB open with two rounds of reads, and both at once. Medians of 20 rounds:

| | alone | beside the other |
|---|---:|---:|
| OPFS walk | 20.4 ms | 25.0 ms |
| IndexedDB open and reads | 13.8 ms | 17.0 ms |

Each part is about a fifth slower beside the other, and the pair ends at 25 ms against 34 ms one after the other. The
open keeps overlapping them.

## Not measured

- Opens of a database with more than a few runs, where the worker opens more files.
- A first visit, which fetches every script from the network.
