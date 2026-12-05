---
description: What surprised me while building a key-value store on OPFS and IndexedDB, from a slow async file API to locks that outlive their page.
---

# The pain and anguish of using OPFS

30 November 2026 · Guido D'Orsi

IndexedDB is the standard, but it's (almost always) slow, and [a pain to work with](https://gist.github.com/pesterhazy/4de96193af89a6dd5ce682ce2adff49a).

I needed something better and lighter than shipping SQLite as WASM, so I started looking for a way to build something that would let me pick a better tradeoff.

I went naturally for OPFS, which is the FS API that browsers provide, and started hacking a storage engine.

I've anticipated the task to be challenging, but I wasn't expecting it to be this bad!

### What's OPFS

OPFS is a private file system that the browser gives to every origin, and it comes with two APIs.

The async one works everywhere, tabs included:

```js
const root = await navigator.storage.getDirectory();
const handle = await root.getFileHandle("data.bin", { create: true });

// Reading: getFile() gives you a File, and you slice the range you need
const file = await handle.getFile();
const bytes = await file.slice(0, 4096).arrayBuffer();

// Writing: the writes go to a copy of the file...
const writable = await handle.createWritable();
await writable.write(bytes);
// ...and the copy replaces the file only when you close it
await writable.close();
```

The sync one works only inside a WebWorker:

```js
const root = await navigator.storage.getDirectory();
const handle = await root.getFileHandle("data.bin");

// Opening the handle locks the file,
// nobody else can open it until you close it
const access = await handle.createSyncAccessHandle();

// From here reads and writes are plain sync calls, in place, at any offset
const buffer = new Uint8Array(4096);
access.read(buffer, { at: 0 });
access.write(buffer, { at: 4096 });

access.flush();
access.close();
```

> [!NOTE]
> The lock can be relaxed with the [`mode` option](https://developer.mozilla.org/en-US/docs/Web/API/FileSystemFileHandle/createSyncAccessHandle#mode), for example `read-only` lets many readers open the same file, but for now only Chrome supports it.

### Sync or Async?

The first thing to decide is which of the two APIs to use.

The sync API has two big limits:

- it works only inside a dedicated WebWorker, so a tab has to send a message and wait for the answer on every read
- the handle locks the file, so two tabs can't have the same file open and must coordinate

The async one is slower, but it has none of these limits. Every tab can read the files directly, with no lock and no worker in the middle.

Its weak spot is `createWritable()`, which writes to a copy and swaps it with the file at the end.

Every tab of an app needs to read the data, so I went with the async API, and looked for an engine design that doesn't mind its slow writes.

## The design

An LSM engine fits the async API well.

<Illustration name="lsm" caption="LSM engine: every write goes to a log (the WAL) and to a sorted table in memory. A full table is saved as a sorted file that never changes, and compaction merges the files into bigger ones." />

When compacting, the LSM engine writes immutable files, so `createWritable()` rewriting the entire file every time is not a problem.

Also, since the files never change, every tab can read them with the async API, with no lock to share.

That was the plan, at least. Building it, I've been surprised many times, and these are the main WOW moments for me:

## Surprise!

### The async file API is about 30 times slower

I knew that async OPFS is slower than the sync alternative.

A sync access handle only opens in a dedicated Worker, so the tab has to ask a worker for every read.

My guess was that talking to the worker would cost more than the read saved.

Well, it turns out that I was very much wrong.

Reading a 32 KiB slice of a file with `file.slice().arrayBuffer()` takes about 160 µs, the same slice with a sync access handle takes 5 µs (Chrome 157 on M5 Max).

Reading the same bytes with the sync API takes 5 µs, adding the cost of using `postMessage` to communicate between WebWorker and main thread it takes around [15 to 20 µs](../../docs/research/worker-read-only-handles.md), still 8 times faster than the async call.

Promises are well known to be slow, so an async API must be slower than the sync alternative, but the difference can't be explained only by this.

I couldn't explain to myself such a big difference, so I [went checking in the Chromium source](../../docs/research/async-read-overhead.md) what happens during an async read.

On every read, the browser opens the file again, reads the bytes and sends them back to the tab.

A sync handle opens the file once, and from there a `read` is a plain read with no messages at all.

<Illustration name="reads" caption="An async read asks the browser process, which opens the file again every time. A sync handle opens it once." />

### Navigating away from a page can still hold locks

I'm using SharedWorker to run compaction to keep the scheduling of it simple.

Unfortunately SharedWorker has baseline 2026, and `createWritable` is supported on Safari only since 2025.

I want a decent browser support bar for opfs-lsm, so I've been working on a fallback mechanism on WebWorker and sync handle for compaction.

For this I use Web Locks, which turned out to behave quite differently across browsers.

A browser should release a page's Web Locks when the user navigates away right?

Well, not in Safari.

If a navigation triggers the back/forward cache, Safari might hold the Web Lock for as long as the page stays cached!

Ah, and this affects also the locks on the OPFS sync handles.

The fix is to kill the dedicated WebWorker that runs flush and compaction on `pagehide` with `persisted` set when the page is about to be cached, simple but still a bummer because it's a weird logic that's there to work around a broken browser behavior.

### The storage quota API is useless

My plan was to use `navigator.storage.estimate()` to know when the origin is running out of space, and ask the app to free some before the browser starts refusing writes.

It doesn't work. Browsers have reduced the API precision in order to block incognito detection and fingerprinting ([Predictable reported storage quota](https://groups.google.com/a/chromium.org/g/blink-dev/c/7q0YGQNVkjs)). In Chrome for example the `quota` returns the current `usage` plus 10 GiB, whatever the real limit is.

So I've changed approach to use a [reserve file](../../docs/research/storage-estimate.md) in order to detect when space is almost full. It's a file that keeps a slot of 24 MiB booked so when `QuotaExceeded` comes I know I have at least 24 MiB more to use before actually exhausting the space.

I don't know why the API is still there, they should just mark it deprecated.

### OPFS files aren't crash-safe on Chrome

This has been the hardest one to deal with!

A database must come back after a crash or a power loss, right?

So I have a test that kills Chrome in the middle of the writes, over and over, and checks what's left on disk.

Well, it turns out that Chrome is the one that doesn't always come back well.

After a crash, the OPFS files created by the next session can be gone one launch later, even when that session was closed normally. The page gets no error at any point, the files are just not there anymore.

It takes a crash at the wrong moment, but in my tests that's 1 crash out of 10. I've [reported it to Chromium](https://issues.chromium.org/issues/583927738), with [a standalone repro](https://github.com/gdorsi/chrome-opfs-torn-log-repro).

All I can do here is to make sure that opfs-lsm reopens in a state that makes sense, even if that means going back to an older state, which is a real bummer.

### Deleting files safely across browsers

With an LSM engine, compaction regularly replaces old SST files with new ones, and `destroyDb` removes the whole folder. Deleting a file in OPFS while another tab might still be reading it turned out to behave oppositely across browsers ([opfs-worker-probes.md](../../docs/research/opfs-worker-probes.md)):

- In Safari, `removeEntry()` lets you delete a file even while another worker still has a `SyncAccessHandle` open on it, so a failed delete won't tell you a reader is still using the file.
- In Chrome, an open `SyncAccessHandle` blocks deleting the file or the database folder, so `destroyDb` fails if any reader still holds a handle.

So you can't rely on OPFS handles to coordinate reclamation in either direction. Every open run file now holds a shared Web Lock (`opfs-lsm:<name>:run:<path>`), and the host deletes a run only when it can take that lock exclusively with `ifAvailable: true`.

To keep continuous compaction from starving a slow tab trying to open a generation, tabs take a shared reclaim lock on retries, while the host skips cleanup whenever that lock is held so readers never stall compaction. When a read worker finishes with a file, it closes its `SyncAccessHandle` *before* releasing the Web Lock and posts on a `BroadcastChannel` (`opfs-lsm-released/<name>`) so the host knows it can sweep once things go quiet. And before `destroyDb` removes the folder, an IndexedDB `versionchange` tells every tab's read worker to close its sync handles first.

### Small issues that still need to be worked around

Beyond the big surprises, OPFS and the APIs around it come with a long tail of browser-specific quirks:

- **`navigator.locks.query()` evicts bfcached tabs in Chrome:** Querying Web Locks causes Chrome to evict any page in the back/forward cache that holds a lock (`WebLocksContention`). To check if a lock is held without kicking cached tabs out, `opfs-lsm` probes locks individually with `{ ifAvailable: true }`.
- **Killing a worker doesn't free its locks immediately, and `SharedWorker` reconnects can hang:** Terminating a worker busy with sync OPFS writes takes **2.0–2.7 s** in Chrome before its Web Lock is released (versus 0–38 ms in Safari and 0–1 ms in Firefox). Worse, reconnecting to a `SharedWorker` right after it calls `self.close()` can silently attach to the dying instance with no reply in all three browsers ([opfs-worker-probes.md](../../docs/research/opfs-worker-probes.md)).
- **Sparse files don't reserve disk space, and Safari's full-disk errors differ:** You can't `truncate()` the 24 MiB reserve file—a sparse file counts against quota without allocating disk blocks, so the host has to physically write 24 MiB of zero bytes ([reserve.md](../../docs/reserve.md)). And when space runs out during a `SyncAccessHandle.write()`, Safari throws `InvalidStateError` when zero bytes fit, while a partial write returns fewer bytes than requested without throwing—both have to be caught and normalized into `QuotaExceededError`.
- **Leftover `.crswap` files after a crash:** When Chrome is killed mid-`createWritable()`, it leaves `<name>.crswap` swap files behind in OPFS and never cleans them up on relaunch ([chrome-kill-findings.md](../../docs/research/chrome-kill-findings.md)). The garbage collector has to sweep stale `.crswap` files while leaving any numbered past the recorded generation alone in case they belong to a write in progress.

## How opfs-lsm works now

Every piece of the architecture ended up shaped around working around these OPFS constraints:

- **IndexedDB for the WAL.** Keeping a shared append log in OPFS breaks as soon as one tab writes while another reads: Chrome fails `getFile()` reads with `NotReadableError` (up to 99% of reads under burst, stalling for up to 2.1 s), Safari returns a snapshot, and Firefox returns live bytes where `File.size` disagrees with the length of the bytes read ([opfs-worker-probes.md](../../docs/research/opfs-worker-probes.md)). IndexedDB gives every tab serialized appends and crash-safe sequencing with no file coordination.
- **Immutable SST files in OPFS, written by one host.** A `SharedWorker` handles flush and compaction so `createWritable()` only ever writes immutable files once. Where the page has no `SharedWorker`, each tab runs that host in a dedicated `WebWorker`; where OPFS has no `createWritable()`, that worker stages `<name>.crswap` files through a `SyncAccessHandle` and renames them into place.
- **A dedicated read worker per page.** On Chrome it opens run files with `createSyncAccessHandle({ mode: "read-only" })` and answers batched reads over `postMessage` to avoid the 30× async read penalty; on other browsers it falls back to `getFile()`.

I call it current because opfs-lsm is still a prototype, and I'm sure the browser has more surprises for me.

If you have built storage on top of the browser and something here looks wrong to you, I'd love to hear it!

And if you want to help, the part that needs it the most is testing outside Chrome. Almost everything above was measured in Chrome, and Safari and Firefox only got a few probe runs.

The code is on [GitHub](https://github.com/gdorsi/opfs-lsm), issues are open, and the docs are [on this site](../../README.md).

*Credits: the title is inspired by ["The pain and anguish of using IndexedDB"](https://gist.github.com/pesterhazy/4de96193af89a6dd5ce682ce2adff49a) from pesterhazy.*
