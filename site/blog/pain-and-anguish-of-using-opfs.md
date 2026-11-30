---
description: What surprised me while building a key-value store on OPFS and IndexedDB, from a slow async file API to locks that outlive their page.
---

# The pain and anguish of using OPFS

30 November 2026 · Guido D'Orsi

[opfs-lsm](https://github.com/gdorsi/opfs-lsm) is a key-value store for web apps, built on OPFS.

I started it because I wanted something better than IndexedDB and lighter than shipping SQLite as WASM.

I've anticipated the task to be challenging, but I wasn't expecting it to be this bad!

A bit of context first.

### What an LSM storage engine is

An LSM storage engine never changes a file in place. Every write goes to a log (the WAL) and to a sorted table in memory. When the table gets big it's saved as a sorted file that never changes, and in the background the files get merged into bigger ones, which is called compaction.

<Illustration name="lsm" />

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

Everybody knows that the sync one is the fast one. It's what SQLite uses when it runs on OPFS.

But it has two big limits:

- it works only inside a dedicated WebWorker, so a tab has to send a message and wait for the answer on every read
- the handle locks the file, so two tabs can't have the same file open and must coordinate

The async one is slower, but it has none of these limits. Every tab can read the files directly, with no lock and no worker in the middle.

Its weak spot is `createWritable()`, which writes to a copy and swaps it with the file at the end. That's bad for a database that updates its files in place, but an LSM engine never does that!

So on paper the async API looked like the natural fit.

### The initial design

This is the plan I started with:

- use IndexedDB for the WAL, because this way I don't need to coordinate writes across tabs
- use an LSM storage, with a SharedWorker for compaction, this way the performance limitations around OPFS createWritable can be worked around and I don't need to deal with the locks that are on OPFS sync handle
- use OPFS async for reads, so every tab can read directly the database files, without having to go through a WebWorker and also deal (again) with sync handles locks
- JavaScript for most of the logic, Rust for the parts where JavaScript suffers the most
- Use `navigator.storage.estimate` to let users manage the storage space, which is something hard to handle when it doesn't come from the DB

The final design is a little different, but not too much, and I've been surprised many times along the way of building it!

These are the main WOW moments for me:

## The async file API is about 30 times slower

I knew that async OPFS is slower than the sync alternative.

A sync access handle only opens in a dedicated Worker, so the tab has to ask a worker for every read.

My guess was that talking to the worker would cost more than the read saved.

Well, it turns out that I was very much wrong.

Reading a 32 KiB slice of a file with `file.slice().arrayBuffer()` takes about 160 µs, the same slice with a sync access handle takes 5 µs (Chrome 157 on M5 Max).

A sync access handle is a blocking `read` call inside the worker, and it comes back in 5 µs.

A whole read through `postMessage` takes [15 to 20 µs](../../docs/research/worker-read-only-handles.md), still 8 times faster than the async call, and can be optimized even further by communicating through SharedArrayBuffer ([around 7 µs](../../docs/research/sab-sync-read.md) in my tests).

Promises are well known to be slow, so an async API must be slower than the sync alternative, but the difference can't be explained only by this.

`file.slice().arrayBuffer()` reads through a `Blob`, and every read is a round trip to the browser process.

I [went through the Chromium source](../../docs/research/async-read-overhead.md) to see why. Every `slice()` registers a brand new `Blob` in the browser process, and `arrayBuffer()` then asks the browser process to read it. For every single read the browser looks the file up, stats it twice, opens it, seeks, reads the bytes and sends them back to the tab through a pipe. Nothing is kept for the next read, so the next `slice()` starts all over again, open included. A sync handle pays that price once. When it's created the browser process opens the file and hands it over to the worker, and from there a `read` is a plain read on a file the worker already holds, with no messages at all.

For now I'm still on the async API. Moving to sync handles isn't simple, because each one takes [an exclusive lock](https://developer.mozilla.org/en-US/docs/Web/API/FileSystemFileHandle/createSyncAccessHandle) on its file, but I'll probably do it in the future.

In the end this makes me wonder, why the hell is the async API so nerfed!?!?

## The storage quota API is useless

My plan was to use `navigator.storage.estimate()` to know when the origin is running out of space, and ask the app to free some before the browser starts refusing writes.

It can't work. In Chrome the `quota` it returns is just the current `usage` plus 10 GiB, whatever the real limit is. Chrome does it on purpose. The number used to give away incognito mode and helped fingerprinting, so they announced the fake value for version 133 ([Predictable reported storage quota](https://groups.google.com/a/chromium.org/g/blink-dev/c/7q0YGQNVkjs)). A check like "we are at 90% of the quota" never fires.

Safari isn't much better. On Safari 26 `usage` hadn't dropped two seconds after I deleted a 64 MiB file.

So I've switched to use a [reserve file](../../docs/research/storage-estimate.md), that keeps a slot of 24 MiB booked so when QuotaExceeded comes I know I have at least 24 MiB more to use before actually exhausting the space.

I don't know why the API is still there, they should just mark it deprecated.

## Navigating away from a page can still hold locks

This has been very surprising to me!

SharedWorker has baseline 2026, and `createWritable` is supported on Safari only since 2025.

I want a higher browser support bar for opfs-lsm, so I've been working on a fallback mechanism on WebWorker and sync handle for compaction.

For this I use Web Locks, which also turned out to behave differently across browsers.

A browser should release a page's Web Locks when the user navigates away right?

Well, not in Safari.

If a navigation triggers the back/forward cache, Safari might hold the Web Lock and OPFS file handles for as long as the page stays cached!

The fix is to kill the WebWorker and its locks on `pagehide` when the page is about to be cached, simple but still a bummer because it's a weird logic that's there to work around a broken browser behavior.

## Chrome doesn't always survive its own crash

This has been the hardest one to deal with!

A database must come back after a crash or a power loss, right?

So I have a test that kills Chrome in the middle of the writes, over and over, and checks what's left on disk.

Well, it turns out that Chrome is the one that doesn't always come back well.

After a crash, the OPFS files created by the next session can be gone one launch later, even when that session was closed normally. The page gets no error at any point, the files are just not there anymore.

It's rare, but it's there. I've [reported it to Chromium](https://issues.chromium.org/issues/583927738), with [a standalone repro](https://github.com/gdorsi/chrome-opfs-torn-log-repro).

And it's not only OPFS. Sometimes Chrome [damages its own IndexedDB store](../../docs/research/corruption-hardening-test-suite.md), and at the next launch it just deletes every IndexedDB database of the origin, WAL included!

I use IndexedDB with relaxed durability (the default setting), so losing the newest writes is expected. Losing every database is not!

Chrome is [moving IndexedDB from LevelDB to SQLite](https://chromestatus.com/release-notes/156#feature-5161589557821440), so I expect this one to go away once that rollout is complete.

Sadly that won't help with the OPFS issue, because OPFS keeps its file names in a separate LevelDB database that isn't moving anywhere.

There is no API to prevent any of this, so all I can do is to make sure that opfs-lsm reopens in a state that makes sense, with the newest writes lost but nothing missing in the middle.

That works when the WAL gets wiped. When Chrome loses the files it doesn't, the database goes back to an older state, which is a real bummer.

## The current design

After all these surprises, this is where opfs-lsm stands today:

- IndexedDB for the WAL. This one survived as it was.
- An LSM storage on OPFS, with a SharedWorker doing flush and compaction. Where the page has no SharedWorker, each tab runs that work in a dedicated WebWorker of its own. Where OPFS has no `createWritable()`, that worker writes the files through a sync handle.
- OPFS async for reads, straight from each tab. Slow, as seen above, so sync reads through a WebWorker are probably coming.
- TypeScript for most of the logic, and [AssemblyScript in place of Rust](../../docs/research/wasm-engine-language.md) for the WASM part.
- No `navigator.storage.estimate()`. Moved to use a reserve file to catch QuotaExceeded errors before storage space is actually exhausted.

I call it current because opfs-lsm is still a prototype, and I'm sure the browser has more surprises for me.

If you have built storage on top of the browser and something here looks wrong to you, I'd love to hear it!

And if you want to help, the part that needs it the most is testing outside Chrome. Almost everything above was measured in Chrome, and Safari and Firefox only got a few probe runs.

The code is on [GitHub](https://github.com/gdorsi/opfs-lsm), issues are open, and the docs are [on this site](../../README.md).

*Credits: the title is inspired by ["The pain and anguish of using IndexedDB"](https://gist.github.com/pesterhazy/4de96193af89a6dd5ce682ce2adff49a) from pesterhazy.*
