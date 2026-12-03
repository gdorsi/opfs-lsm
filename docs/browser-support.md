# Browser support

`@opfs-lsm/kv` needs a worker, OPFS, IndexedDB and WebAssembly in the page. Its host runs in a SharedWorker, or in a dedicated Worker where the page has no SharedWorker or OPFS has no `createWritable()`. Either host flushes and compacts when it can write OPFS files: through `createWritable()`, or [without it](#without-createwritable) where a sync access handle works there. Where neither works, or the browser refuses OPFS as in a [private window](#private-windows), `openDb` still opens, and the host [writes no file](#where-the-host-cannot-write). Where OPFS or a worker of either kind is missing, the browser refuses to start the worker, or the wasm engine or the IndexedDB store fails to load, `openDb` rejects with `StorageUnavailableError`. It never falls back to memory.

Four APIs set the minimum version at which the host writes through `createWritable()` in every browser. Everything else kv uses shipped earlier, including Web Locks, BroadcastChannel and the WebAssembly features in the engine.

| API | Chrome, Edge | Firefox | Safari | Chrome Android | Firefox Android | Safari iOS |
| --- | --- | --- | --- | --- | --- | --- |
| `Worker` with `type: "module"` | 80 | 114 | 15 | 80 | 114 | 15 |
| OPFS `FileSystemFileHandle.createWritable()` | 86 | 111 | 26 | 109 | 111 | 26 |
| `crypto.randomUUID()` | 92 | 95 | 15.4 | 92 | 95 | 15.4 |
| `Object.hasOwn()` | 93 | 92 | 15.4 | 93 | 92 | 15.4 |
| **Minimum for kv with a host that writes this way** | **93** | **114** | **26** | **109** | **114** | **26** |

SharedWorker sets no minimum. The host runs in one where the page has it, and in a dedicated Worker, which writes its files the same way, where the page has none.

A page's tabs read run files through one dedicated Worker per page, which sets no minimum either. It reads through a sync access handle opened with `mode: "read-only"` where `createSyncAccessHandle()` takes that option: MDN lists it from Chrome and Edge 121, and in no version of Firefox or Safari. Elsewhere it reads through `getFile()`, as a tab did before. In Chrome, that read costs about the same in a worker as on the main thread ([worker-read-only-handles.md](research/worker-read-only-handles.md#probe-one-read-costs-160-µs-today-and-about-20-µs-through-a-dedicated-webworker)).

Where OPFS has no `createWritable()`, the host runs in a dedicated Worker and [stages its files](#without-createwritable) through a sync access handle. MDN lists that handle in a dedicated Worker from Chrome 102, Firefox 111 and Safari 15.2. By that data a host writes files from Baseline 2023, set by module Workers in Firefox 114 on June 6, 2023. Only Chrome has run that path, so the tested floor stays Baseline 2025. Each minimum is the highest version in its column.

kv with a host that writes this way is Baseline 2025. [Baseline](https://web.dev/baseline) names the year a feature works in every core browser: Chrome, Edge, Firefox, and Safari, on desktop and on mobile. The last minimums in the table, Safari 26 and Safari iOS 26, shipped on September 15, 2025.

- Safari had OPFS from 15.2, but until `createWritable()` came in Safari 26 it could only write a file through `createSyncAccessHandle()`. On Safari and iOS 15.2 to 25 each handle starts its host in a dedicated Worker, which writes its files [that way](#without-createwritable).
- Chrome on Android had no SharedWorker until 148, and Samsung Internet has none. There each handle starts its host in a dedicated Worker.
- Android WebView: MDN lists SharedWorker there from 148, but WebView 154, the version tested, has none, so in apps and browsers built on it each handle starts its host in a dedicated Worker.
- Code inside a dedicated WebWorker has no SharedWorker in any browser, so an `openDb` called there starts its host in another dedicated Worker.
- Where each handle starts a host of its own, the hosts of one database keep it consistent and share one reserve ([Reserve](reserve.md#several-hosts)).
- `@opfs-lsm/tanstack-db` also calls `Promise.withResolvers()`, which raises its minimum to Chrome and Edge 119, Firefox and Firefox Android 121.
- `@opfs-lsm/kv/tuple` also calls `String.prototype.isWellFormed()`, which raises its minimum to Chrome and Edge 111, and Firefox and Firefox Android 119.
- `@opfs-lsm/docstore` also calls `String.prototype.isWellFormed()`, itself and through `@opfs-lsm/kv/tuple`, so it has the same minimum. So does `@opfs-lsm/yjs`, which calls it on a document name.

## Without createWritable

The OPFS spec gives `createSyncAccessHandle()` to dedicated Workers only. So where OPFS has no `createWritable()`, each handle starts its host in a dedicated Worker, even where the page has a SharedWorker. The host checks the handle when it starts: it writes one byte to a scratch file in `opfs-lsm/` through a sync access handle, renames the file, reads the byte back, and removes the file.

- If every step works, the host flushes and compacts as in any other browser. It writes each file as `<name>.crswap`, flushes it, and renames it into place.
- If a step fails, the host [writes no file](#where-the-host-cannot-write).

Requests that arrive while the host finds out wait for the answer. A browser with `createWritable()` writes no scratch file.

This path has run in Chrome ([Versions and tests](#versions-and-tests)). No Safari or iOS has run it in a dedicated Worker, so there the scratch file decides, and no minimum version is claimed.

## Where the host cannot write

A host writes no file where the browser refuses OPFS, as in a [private window](#private-windows), or where it has neither `createWritable()` nor a sync access handle that writes the scratch file. MDN lists one of the two in a dedicated Worker of every browser with OPFS, so the second happens where the scratch file fails.

A host that writes no file still serves every tab. Each write lands in the IndexedDB WAL, so the data persists and every tab of the origin sees it, and `dangerousDestroy` and recovery work as with a writing host. Nothing flushes or compacts, which costs:

- Each tab holds the whole database in its memtable.
- The WAL grows with every write, overwrite and delete, and each `openDb` replays all of it.
- A delete frees no space. `dangerousDestroy` and `destroyDb` do, with the run files a writing host left, and so does the first open in a browser whose host writes, which flushes the whole WAL.
- No [large value](large-values.md) is freed, not even one that was overwritten or deleted. `destroyDb` frees them all.
- It keeps no reserve. A write the browser refuses rejects with `StorageFullError` after one more try. `onStorageFull` is called only when a writing host in another context keeps a reserve, which the refusal releases.

Node tests on fake-indexeddb cover this path, and so do the private window runs below.

## Private windows

```ts
// The same call in every window. In a private window of Safari or Firefox,
// the rows live in IndexedDB until the window closes.
const db = await openDb({ name: "notes" });
```

| Private window of | `getDirectory()` there | kv |
| --- | --- | --- |
| Chrome | works | flushes and compacts, as in any window |
| Firefox | rejects with `SecurityError` | opens on the IndexedDB WAL alone: the host [writes no file](#where-the-host-cannot-write) |
| Safari | rejects with `UnknownError` | the same |

kv reads those two names as the browser refusing OPFS once `getDirectory()` meets one on 3 tries in a row, because Safari also names a transient failure `UnknownError`. There, `destroyDb` removes the IndexedDB database and leaves any files a normal window wrote. A database whose IndexedDB already records flushed files does not open there: `openDb` rejects with `StorageUnavailableError` and changes nothing, and the rows read back once OPFS works again.

These ran in Playwright 1.65.2 on an M2 Pro: an incognito context of Chromium 159, an ephemeral context of WebKit 27.2, and Firefox 159 with private browsing on. In WebKit and Firefox the LinearLite demo stored 100,000 issues and showed them again after a reload, which replayed the WAL in 0.6 to 0.8 s in WebKit and 1.3 to 1.7 s in Firefox, against 0.15 s in a normal Firefox window. Real Safari and Firefox private windows have not run.

## Versions and tests

Versions are from [MDN browser-compat-data](https://github.com/mdn/browser-compat-data) 8.1.8. The engine is tested in desktop Chrome and on Android. In Chromium 160 on a Pixel 4a, the two-tab proofs and every benchmark workload pass, and no kill in the kill-and-recover loop lost an acked write. The Android run has limits:

- It covers one phone and a Chromium snapshot build, not Chrome stable.
- Android runs the SharedWorker in the process of the tab that created it. When another tab of the app is in front, that process is confined to two small cores, and ingest and compaction run there.
- On a locked phone the whole browser is confined to those cores. There, an `ingest()` call after a `StorageFullError` took more than 20 s in 5 of 7 runs. Unlocked, 6 of 6 answered. No acked write was lost.
- The kill loop cannot observe a crashed tab or kill one renderer on Android, so those two kinds are not covered.

The findings and the scripts that drive a phone over adb are in [the Android device run](research/android-device-run.md).

Hosts in dedicated Workers ran in desktop Chrome 158 with SharedWorker removed from each page, so each handle started its own and the hosts of two tabs wrote one database. The two-tab proof passed with those hosts, and with SharedWorker kept and `createWritable()` hidden, where the pages started dedicated Workers that stage their files. The kill loop ran 10 minutes for each, over all six kill kinds: 149 of 149 iterations passed with `createWritable()` and 145 of 145 with staged files.

Where hosts run in dedicated Workers, a frozen tab freezes its host too. A tab frozen while its host flushes or compacts makes every other tab's flush wait until it resumes or closes. Puts go on until a tab's memtable reaches its 16 MiB limit. In Chrome 158, with the freeze forced through DevTools, the other tab's flush ended within about 100 ms of the resume and no row was lost. A tab frozen while its host is idle delays nothing. Freezes that the browser decides on itself, such as Chrome's Energy Saver or Android's background tabs, are not tested. Chrome's Energy Saver does not freeze a tab whose Web Lock another tab waits on ([Chrome for Developers](https://developer.chrome.com/blog/freezing-on-energy-saver)).

A tab that enters the back/forward cache stops its dedicated Worker host, and a new host starts when the tab returns. So a cached tab holds no lock that a flush waits for. Its page still holds shared locks on the run files it reads, which delays their removal. In Chrome 158 a tab came back from the cache mid-flush, and its new host finished that flush. Chrome evicts a cached page once another tab asks for one of its locks, or lists them with `navigator.locks.query()`. Safari is untested.

The host that writes without `createWritable()` ran in two places:

- **Desktop Chrome 158**, in those dedicated Workers, with `createWritable()` hidden in the pages and the testing worker.
- **Safari 18.6 on macOS**, from the SharedWorker, before pages without `createWritable()` started dedicated Workers. Safari also gives a SharedWorker a sync access handle, which the spec does not. The scratch file passed and left nothing behind. In a two-tab run the host flushed, compacted and wrote its reserve, and rows read back from run files after a reload.

Firefox and iOS are not tested yet.
