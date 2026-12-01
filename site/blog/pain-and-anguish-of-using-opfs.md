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

## The first attempt

A [B+Tree](https://en.wikipedia.org/wiki/B%2B_tree) storage engine, built with Rust using the OPFS sync API.

The B+Tree is one of the simplest kinds of storage engine, but still fast enough, Rust looked like a must, also because JavaScript is terrible at managing tree-like structures and everyone knows that Promises are slow, so I went directly for the sync API.

Didn't work for me.

The sync API of OPFS forces you to use a WebWorker, and the file access is limited to 1 handle at a time.

So to make the engine work multi-tab I've built a leader election system.

The problem here is, when the leader is on a non-active tab the browsers (Safari and Firefox) might decide to throttle or even freeze the WebWorker, along with their handle!

Also, by building everything in Rust, the bundle size cost was non-trivial.

So I dropped this design and changed direction.

## The second attempt

So I decided to pivot to a different architecture, and to use an LSM engine which would let me work around the performance issues on writing files with the async API.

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

It can't work. In Chrome the `quota` it returns is just the current `usage` plus 10 GiB, whatever the real limit is. Chrome does it on purpose. The number used to give away incognito mode and helped fingerprinting, so they announced the fake value for version 133 ([Predictable reported storage quota](https://groups.google.com/a/chromium.org/g/blink-dev/c/7q0YGQNVkjs)). A check like "we are at 90% of the quota" never fires.

Safari isn't much better. On Safari 26 `usage` hadn't dropped two seconds after I deleted a 64 MiB file.

So I've switched to use a [reserve file](../../docs/research/storage-estimate.md), that keeps a slot of 24 MiB booked so when QuotaExceeded comes I know I have at least 24 MiB more to use before actually exhausting the space.

I don't know why the API is still there, they should just mark it deprecated.

### OPFS files aren't crash-safe on Chrome

This has been the hardest one to deal with!

A database must come back after a crash or a power loss, right?

So I have a test that kills Chrome in the middle of the writes, over and over, and checks what's left on disk.

Well, it turns out that Chrome is the one that doesn't always come back well.

After a crash, the OPFS files created by the next session can be gone one launch later, even when that session was closed normally. The page gets no error at any point, the files are just not there anymore.

It takes a crash at the wrong moment, but in my tests that's 1 crash out of 10. I've [reported it to Chromium](https://issues.chromium.org/issues/583927738), with [a standalone repro](https://github.com/gdorsi/chrome-opfs-torn-log-repro).

All I can do here is to make sure that opfs-lsm reopens in a state that makes sense, even if that means going back to an older state, which is a real bummer.

## The current design

After all these surprises, this is where opfs-lsm stands today:

- IndexedDB for the WAL. This way I can handle this part without having to coordinate the different tabs' writes.
- An LSM storage on OPFS, with a SharedWorker doing flush and compaction. Where the page has no SharedWorker, each tab runs that work in a dedicated WebWorker of its own. Where OPFS has no `createWritable()`, that worker writes the files through a sync handle.
- OPFS sync for reads in read-only mode for Chrome, OPFS async for the other browsers.
- TypeScript for most of the logic, and [AssemblyScript in place of Rust](../../docs/research/wasm-engine-language.md) for the WASM part (wins on the bundle size, and the complexity of the WASM modules isn't too high).

I call it current because opfs-lsm is still a prototype, and I'm sure the browser has more surprises for me.

If you have built storage on top of the browser and something here looks wrong to you, I'd love to hear it!

And if you want to help, the part that needs it the most is testing outside Chrome. Almost everything above was measured in Chrome, and Safari and Firefox only got a few probe runs.

The code is on [GitHub](https://github.com/gdorsi/opfs-lsm), issues are open, and the docs are [on this site](../../README.md).

*Credits: the title is inspired by ["The pain and anguish of using IndexedDB"](https://gist.github.com/pesterhazy/4de96193af89a6dd5ce682ce2adff49a) from pesterhazy.*
