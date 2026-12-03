# Browser support

| Browser | Chrome, Edge | Firefox | Safari | Chrome Android | Firefox Android | Safari iOS |
| --- | --- | --- | --- | --- | --- | --- |
| Minimum version | 93 | 114 | 26 | 109 | 114 | 26 |

kv needs a module `Worker`, OPFS, IndexedDB and WebAssembly. Without them, as in Node, `openDb` rejects with `StorageUnavailableError`. It never falls back to memory.

- Where the page has no SharedWorker, as in Chrome Android before 148, Samsung Internet or a dedicated WebWorker, each tab starts a dedicated Worker that does the same work.
- Safari 15.2 to 25 has no `createWritable()`. There kv writes its files through a sync access handle in a dedicated Worker, a path tested only in Chrome.
- `@opfs-lsm/docstore`, `@opfs-lsm/yjs` and `@opfs-lsm/kv/tuple` need Chrome 111 and Firefox 119. `@opfs-lsm/tanstack-db` needs Chrome 119 and Firefox 121.

kv is tested in desktop Chrome and in Chromium on Android. Safari and Firefox are less tested.

## Private windows

| Private window of | kv |
| --- | --- |
| Chrome | works as in any window |
| Firefox, Safari | the browser refuses OPFS, so the [host writes no file](#where-the-host-cannot-write) |

## Where the host cannot write

Where the browser refuses OPFS, or no worker can write its files, `openDb` still opens. Every write lands in the IndexedDB log, every tab sees it, and it survives a reload. Nothing is flushed or merged, which costs:

- Each tab holds the whole database in memory.
- The log grows with every write, and each `openDb` replays all of it.
- A delete frees no space. `destroyDb` does.
- There is no reserve, so a write the browser refuses rejects with `StorageFullError`.
