---
description: What surprised me while building a key-value store on OPFS and IndexedDB, from a slow async file API to how little WASM a database needs.
---

# The things I didn't know about browsers before working on OPFS-LSM

30 November 2026 · Guido D'Orsi

[opfs-lsm](https://github.com/gdorsi/opfs-lsm) is a key-value store for web apps.

It has been born out of my need of having a storage layer that's better than what's shipped in the browser and lighter than compiling a general purpose DB in WASM.

I've anticipated the task to be challenging, but I wasn't expecting it to be this bad!

My initial design was:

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

A whole read through `postMessage` takes 15 to 20 µs ([research note](../../docs/research/worker-read-only-handles.md)), still 8 times faster than the async call.

Promises are well known to be slow, so an async API must be slower than the sync alternative, but the difference can't be explained only by this.

So I went to read the spec first, and then the Chromium source.

### What the spec asks for

The async read is made of two calls, and the [File API spec](https://w3c.github.io/FileAPI/) describes both.

[`slice()`](https://w3c.github.io/FileAPI/#dfn-slice) only returns a new `Blob` that points to a range of bytes. No I/O there.

[`arrayBuffer()`](https://w3c.github.io/FileAPI/#dom-blob-arraybuffer) does the real work. It [creates a stream](https://w3c.github.io/FileAPI/#blob-get-stream), reads the bytes "in parallel" (which means away from the thread that made the call), queues a task to bring them back and resolves a promise.

There is also a rule about changes. The `File` returned by [`getFile()`](https://fs.spec.whatwg.org/#api-filesystemfilehandle-getfile) is a [snapshot](https://w3c.github.io/FileAPI/#SnapshotStateFR) of the file as it was in that moment. If the file changes later the reads are supposed to fail with a `NotReadableError`, so the browser has to check on every read.

The sync handle skips all of this. Its [`read()`](https://fs.spec.whatwg.org/#api-filesystemsyncaccesshandle-read) has no "in parallel" step and no snapshot to check. The lock is taken once, by [`createSyncAccessHandle()`](https://fs.spec.whatwg.org/#api-filesystemfilehandle-createsyncaccesshandle).

So the spec explains why the async read can't be as cheap as the sync one. For every read it wants a trip to another thread and back, plus a check that the file is still the same.

But that is more or less what my read through `postMessage` does, and that one takes 15 to 20 µs. Where are the other 140 µs?

### What Chrome does

The rest comes from how Chrome implements it (I've read the source at [this commit](https://chromium.googlesource.com/chromium/src/+/a5d6fca5e6ae60af1fa95560ae4b55be21dadf44)).

In Chrome a `Blob` lives in the browser process and not in the tab, so every read is a round trip to it:

- [`slice()`](https://chromium.googlesource.com/chromium/src/+/a5d6fca5e6ae60af1fa95560ae4b55be21dadf44/third_party/blink/renderer/core/fileapi/blob.cc#234) registers a brand new `Blob` in the browser process, and it takes two messages
- [`arrayBuffer()`](https://chromium.googlesource.com/chromium/src/+/a5d6fca5e6ae60af1fa95560ae4b55be21dadf44/third_party/blink/renderer/core/fileapi/file_reader_loader.cc#78) creates a pipe and sends a third message, which asks the browser process to read the blob into it
- the browser process [looks the file up](https://chromium.googlesource.com/chromium/src/+/a5d6fca5e6ae60af1fa95560ae4b55be21dadf44/storage/browser/file_system/sandbox_file_stream_reader.cc#55) and stats it, to get the size and to check the modification time
- then it [stats the file again, opens it, seeks and reads the bytes](https://chromium.googlesource.com/chromium/src/+/a5d6fca5e6ae60af1fa95560ae4b55be21dadf44/storage/browser/file_system/local_file_stream_reader.cc#116), and sends them back to the tab through the pipe

Nothing is kept for the next read, so the next `slice()` starts all over again, open included.

A sync handle pays that price once. When it's created the browser process [opens the file and hands it over to the worker](https://chromium.googlesource.com/chromium/src/+/a5d6fca5e6ae60af1fa95560ae4b55be21dadf44/content/browser/file_system_access/file_system_access_file_handle_impl.cc#475), and from there a `read` is [a plain read on a file the worker already holds](https://chromium.googlesource.com/chromium/src/+/a5d6fca5e6ae60af1fa95560ae4b55be21dadf44/third_party/blink/renderer/modules/file_system_access/file_system_access_regular_file_delegate.cc#51), with no messages at all.

The spec only asks to check that the file didn't change. Nothing in it stops a browser from keeping the file open between two reads, so most of those 160 µs are Chrome's choice and not the spec's.

We could optimize the sync handle even further using a SharedArrayBuffer to pass messages (cost goes down to 7 µs, see the [SharedArrayBuffer research note](../../docs/research/sab-sync-read.md)) but browser vendors have made SharedArrayBuffer quite hard to adopt for libraries (the page must be [cross-origin isolated](https://developer.mozilla.org/en-US/docs/Web/API/Window/crossOriginIsolated), which takes both the COOP and the COEP headers).

I'm still on async API, because the switch isn't quite simple.

Sync handles come with [an exclusive lock on the file](https://developer.mozilla.org/en-US/docs/Web/API/FileSystemFileHandle/createSyncAccessHandle), but probably going to do it in the future.

But, in the end, this makes me wonder, why the hell the Async API is so nerfed!?!?

## The storage quota API is useless

My plan was to read `navigator.storage.estimate()` to know when the origin is running out of space, and ask the app to free some before the browser starts refusing writes.

It can't work. In Chrome the `quota` it returns is just the current `usage` plus 10 GiB, whatever the real limit is. Chrome does it on purpose. The number used to give away incognito mode and helped fingerprinting, so they announced the fake value for version 133 ([Predictable reported storage quota](https://groups.google.com/a/chromium.org/g/blink-dev/c/7q0YGQNVkjs)). A check like "we are at 90% of the quota" never fires.

Safari isn't much better. On Safari 26 `usage` hadn't dropped two seconds after I deleted a 64 MiB file.

So I've switched to use a reserve file, that keeps a slot of 24 MiB booked so when QuotaExceeded comes I know I have at least 24 MiB more to use before actually exhausting the space. This is [the PR that moved away from the estimate](https://github.com/gdorsi/opfs-lsm/pull/347), and this is [how the reserve works](../../docs/reserve.md).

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

## AssemblyScript wasm is as fast as Rust and Zig, at half the size

kv has a small WebAssembly engine. It encodes files, scans blocks, and merges files during compaction.

My first pick was of course Rust, which has always been my go-to language when targeting WASM.

Still one of the main goals was to keep the library as small as possible, so I went for the no-std path using [talc](https://crates.io/crates/talc) as allocator.

The size was still too big for the amount of stuff I was doing with Rust, so I tried Zig and AssemblyScript.

The sizes, gzipped. Rust, 13.3 kB (`opt-level = "z"`, fat LTO, `panic = "abort"` and `wasm-opt -Oz`, with the hot crate at `opt-level = 3`). Zig 0.17 in `ReleaseFast`, 12.8 kB. AssemblyScript 0.28 only 6.5 kB (less than the half of Rust!!!).

Both Zig and AssemblyScript did use less memory compared to Rust and were a little faster at encoding files, while scans and merges stayed about the same. Part of it is probably the smaller abstraction on the memory allocation and so the fewer controls around it (like bounds checks), and part is that I made better implementation choices in the ports. The numbers are in the [AssemblyScript PR](https://github.com/gdorsi/opfs-lsm/pull/400) and in the [Zig PR](https://github.com/gdorsi/opfs-lsm/pull/397).

The logic is so simple and bounded that I can take the complexity hit, and pay it with a bigger amount of tests around the WASM modules.

C could also have been a good candidate, but AssemblyScript is great also because it doesn't bring any complex build dependency. (still, will do a check in the future!)

## You don't need wasm if you pick the right data structures

My initial plan was JavaScript for most of the logic, and WASM for the parts where JavaScript suffers the most. It turns out those parts are way fewer than I thought!

Today every `get`, `put` and scan runs in TypeScript, on the tab's main thread. WASM only does the bulk work in the background. It sorts and encodes the files on flush, merges them during compaction and checks their CRCs. On the read path it has a single job, which is filtering a scan inside a block.

The language of the WASM part matters even less. When I had both the Rust and the Zig engines I ran them side by side in the same Chrome session, and none of the 27 benchmark phases showed a measurable difference. The benchmarks wait for IndexedDB and OPFS, not for the engine.

### Where JavaScript is fast enough

JavaScript is fast when the data sits in a few flat byte arrays and the code searches them in place.

A `get` over pages that are already in memory takes about 1.3 µs.

The memtable keeps its rows sorted, in chunks of up to 1,024. A write finds its place with a binary search that skips the bytes a key shares with both bounds, and one search takes about 0.4 µs.

Keys and values don't get copied around. They stay in the bytes of their block until a scan hands the entry out, and a batch read from the WAL is a single `ArrayBuffer` that gets decoded into views, not copies.

### Where JavaScript is slow

Allocation is the big one. The garbage collector was in the top three of every write profile, 57 ms out of 259 ms in one of them. Chrome gives every typed array over 64 bytes its own buffer, so copying a 70 to 200 byte key that way costs about 270 ns. Copying it into a shared pool costs about 75 ns.

Then there are objects that sit apart in memory. A probe of the binary search reads a row object and then its key, and those two reads cost more than the compare itself.

Then cold code. One query took 3.8 ms on its first call, then 930 µs, 570 µs and 420 µs, and about 240 µs by the 30th. My benchmarks take calls 2 to 4 as the warm number, so a gain in fully optimized code doesn't even show up there.

The profiles are in [A profile pass over the kv and docstore hot paths](../../docs/research/hot-path-profile-pass.md) and [A third profile pass](../../docs/research/third-profile-pass.md).

## The semi-final design

After all these surprises, this is where opfs-lsm stands today:

- IndexedDB for the WAL. This one survived as it was.
- An LSM storage on OPFS, with a SharedWorker doing flush and compaction. Where the page has no SharedWorker, each tab runs that work in a dedicated WebWorker of its own. Where OPFS has no `createWritable()`, that worker writes the files through a sync handle.
- OPFS async for reads, straight from each tab. Slow, as seen above, so sync reads through a WebWorker are probably coming.
- TypeScript for most of the logic, and AssemblyScript in place of Rust for the WASM part.
- No `navigator.storage.estimate()`. Moved to use a reserve file to catch QuotaExceeded errors before storage space is actually exhausted.

I call it semi-final because opfs-lsm is still a prototype, and I'm sure the browser has more surprises for me.

If you have built storage on top of the browser and something here looks wrong to you, I'd love to hear it!

And if you want to help, the part that needs it the most is testing outside Chrome. Almost everything above was measured in Chrome, and Safari and Firefox only got a few probe runs.

The code is on [GitHub](https://github.com/gdorsi/opfs-lsm), issues are open, and the docs are [on this site](../../README.md).
