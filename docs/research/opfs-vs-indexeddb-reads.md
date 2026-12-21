# Is an async OPFS read faster than an IndexedDB read?

Status: reference. No, in Chrome. One async OPFS read cost 2 to 4 times an IndexedDB `get`, and in a batch of 200 it cost 3 to 15 times as much per read. A small file written with `createWritable()` cost 3 to 6 times an IndexedDB `put`.

Date: 2026-12-21. Chrome 159 headless, macOS arm64, Apple M2 Pro, load average 2 to 3. The reads do not use kv.

## Results

`node docs/research/opfs-vs-indexeddb-reads/run.mjs 5`. Each cell is the range, over 5 fresh launches, of the median batch, in µs per operation.

| Operation | OPFS async | IndexedDB |
|---|---:|---:|
| Read 100 bytes, one at a time | 187–197.5 | 47–60 |
| Read 32 KiB, one at a time | 197.5–205.5 | 94.5–99 |
| Read 100 bytes, 200 at once | 117–124.5 | 8–8.5 |
| Read 32 KiB, 200 at once | 118.5–129.5 | 34–43 |
| Write 100 bytes, one at a time | 655–705 | 122.5–217.5 |

- **OPFS** reads `file.slice().arrayBuffer()` from one 16 MiB file, with the `File` kept. A write creates or replaces one small file.
- **IndexedDB** opens a transaction per `get`, or one for the batch of 200. A write waits for `complete` at the default durability.
- **Size barely matters to OPFS,** because the cost is fixed per read ([async-read-overhead.md](async-read-overhead.md)). There, a sync handle asked by `postMessage` took 18 to 22 µs for 32 KiB on the same chip, less than either.

## What was not measured

- Firefox, Safari and phones.
- A cold IndexedDB. The page wrote the values just before it read them, which is its good case.
