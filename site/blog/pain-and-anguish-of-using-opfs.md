---
description: What happened when I tried to build a key-value store on OPFS, from async reads slower than IndexedDB to locks that outlive their page.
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

That was the plan, at least.

## The async API is too slow

### Reads are slower than IndexedDB

I knew that async OPFS is slower than the sync alternative, and I was fine with that.

But it's still reading bytes from a file, so it must be faster than IndexedDB, right?

Well, it turns out that I was very much wrong.

Reading a 32 KiB slice of a file with `file.slice().arrayBuffer()` takes about 200 µs, getting the same bytes from IndexedDB takes [about 100 µs](../../docs/research/opfs-vs-indexeddb-reads.md) (Chrome 159 on M2 Pro).

I couldn't explain to myself such a big difference, so I [went checking in the Chromium source](../../docs/research/async-read-overhead.md) what happens during an async read.

On every read, the browser opens the file again, reads the bytes and sends them back to the tab.

<Illustration name="reads" caption="An async read asks the browser process, which opens the file again every time. A sync handle opens it once." />

So I left IndexedDB because it's slow, and I've built something that reads even slower. Bummer!

### Safari got `createWritable()` only in 2025

I knew that the writes were slow, and the LSM design was there to work around that.

What I didn't check is where they work. `createWritable()` is supported only from Safari 26, and on the older versions the async API can't write at all.

## Ok, let's move to the sync API

A sync handle opens the file once, and from there a `read` is a plain read with no messages at all.

The same 32 KiB slice takes about 2 µs, and adding the cost of using `postMessage` to communicate between WebWorker and main thread it takes [around 20 µs](../../docs/research/async-read-overhead.md).

And Safari has it since 2021, so this should fix everything, right?

### Sync handles don't work in a SharedWorker

For writes it's not that easy.

I'm using SharedWorker to run compaction to keep the scheduling of it simple: one worker, all the tabs.

But sync handles work only inside a dedicated WebWorker, and in Chrome a SharedWorker [can't even start one](../../docs/research/worker-read-only-handles.md).

So every tab needs its own WebWorker, and the tabs have to coordinate their writes, or elect a leader that writes for everyone.

> [!NOTE]
> SharedWorker is not a safe bet either. Chrome on Android supports it only since May 2026, and it was [still missing in the WebView](../../docs/research/android-device-run.md) of my Pixel 4a.

### Fast reads are only on Chrome

Reads are ok on Chrome, thanks to `mode: "read-only"`. Every tab opens its own handle on the same file, and nobody has to wait.

Safari and Firefox don't have it, so there a file can be open in one tab at a time, and you need locks to share it.

### Navigating away from a page can still hold locks

So now everything depends on locks, and I've used Web Locks for them.

A browser should release a page's Web Locks when the user navigates away right?

Well, not in Safari.

If a navigation triggers the back/forward cache, Safari might hold the Web Lock for as long as the page stays cached!

Ah, and this affects also the locks on the OPFS sync handles.

The fix is to kill the dedicated WebWorker that runs flush and compaction on `pagehide` with `persisted` set when the page is about to be cached, simple but still a bummer because it's a weird logic that's there to work around a broken browser behavior.

### Safari freezes the background tabs too

The user doesn't even need to navigate away.

When a tab stays in background for some minutes, Safari on Mac [suspends its whole process](../../docs/research/background-tabs.md), and there is no event that tells you about it.

The locks stay held, so one forgotten tab might block the writes of all the others.

Until June 2026 the same thing was happening with IndexedDB transactions, why the hell do I have to care about this!?

I don't have a workaround here yet.

### OPFS files aren't crash-safe on Chrome

A database must come back after a crash or a power loss, right?

So I have a test that kills Chrome in the middle of the writes, over and over, and checks what's left on disk.

Well, it turns out that Chrome is the one that doesn't always come back well.

After a crash, the OPFS files created by the next session can be gone one launch later, even when that session was closed normally. The page gets no error at any point, the files are just not there anymore.

It takes a crash at the wrong moment, but in my tests that's 1 crash out of 10. I've [reported it to Chromium](https://issues.chromium.org/issues/583927738), with [a standalone repro](https://github.com/gdorsi/chrome-opfs-torn-log-repro).

All I can do here is to make sure that opfs-lsm reopens in a state that makes sense, even if that means going back to an older state.

## How opfs-lsm works now

After all these surprises, this is where opfs-lsm stands today:

- IndexedDB for the WAL. This way I can handle this part without having to coordinate the different tabs' writes.
- An LSM storage on OPFS, with a SharedWorker doing flush and compaction. Where the page has no SharedWorker, each tab runs that work in a dedicated WebWorker of its own. Where OPFS has no `createWritable()`, that worker writes the files through a sync handle.
- OPFS sync for reads in read-only mode for Chrome, OPFS async for the other browsers.
- TypeScript for most of the logic, and [AssemblyScript](../../docs/research/wasm-engine-language.md) for the WASM part (it keeps the bundle small, and the WASM modules are simple enough).

It's a mix of sync and async that I'm not happy with. I'm still looking for a better solution, one that works around the Safari bugs.

If you have built storage on top of the browser and something here looks wrong to you, I'd love to hear it!

And if you want to help, the part that needs it the most is testing outside Chrome. Almost everything above was measured in Chrome, and Safari and Firefox only got a few probe runs.

The code is on [GitHub](https://github.com/gdorsi/opfs-lsm), issues are open, and the docs are [on this site](../../README.md).

*Credits: the title is inspired by ["The pain and anguish of using IndexedDB"](https://gist.github.com/pesterhazy/4de96193af89a6dd5ce682ce2adff49a) from pesterhazy.*
