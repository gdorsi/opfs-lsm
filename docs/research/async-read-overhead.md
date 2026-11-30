# Why an async OPFS read costs so much more than a sync one

Status: reference. In Chrome a `file.slice().arrayBuffer()` on an OPFS file took 194 to 198 µs, and a
sync access handle's `read()` took 1.5 to 2 µs. The specs ask an async read for a hop to another
thread and a check that the file did not change, which a worker did in about 20 µs. The rest is how
Chromium reads a `Blob`: three messages to the browser process for every read, and a file that is
opened again each time. [worker-read-only-handles.md](worker-read-only-handles.md) and
[sab-sync-read.md](sab-sync-read.md) hold the two ways around it that were tried.

Date: 2026-11-30. Chrome 158 headless, macOS arm64, Apple M2 Pro, on `e317772c`. The load average
was 1.5 to 1.6 during the runs. The specs were read on the same day. The Chromium source was read
at commit `a5d6fca5`, and its steps were not timed one by one.

## Question

kv read a page of a run file with `file.slice().arrayBuffer()`. Is the cost of that call asked for
by the specs, or does it come from Chromium?

## What the specs ask for

From the [File API](https://w3c.github.io/FileAPI/) and the
[File System Standard](https://fs.spec.whatwg.org/).

- **`slice()` has no read step.** It
  [returns a new `Blob`](https://w3c.github.io/FileAPI/#dfn-slice) over a range of bytes.
- **`arrayBuffer()` leaves the thread and comes back.** It
  [gets a stream](https://w3c.github.io/FileAPI/#blob-get-stream), reads a chunk "in parallel",
  queues a task on the file reading task source to hand the chunk over, reads all bytes and
  resolves a promise.
- **A `File` is a snapshot.**
  [`getFile()`](https://fs.spec.whatwg.org/#api-filesystemfilehandle-getfile) sets the file's
  [snapshot state](https://w3c.github.io/FileAPI/#SnapshotStateFR) to the entry's state at that
  moment. A read whose snapshot no longer matches the storage fails with `NotReadableError`. The
  spec says browsers "may use modification time stamps and other mechanisms", and calls the rest
  an implementation detail.
- **A sync `read()` has neither.** Its
  [steps](https://fs.spec.whatwg.org/#api-filesystemsyncaccesshandle-read) run on the calling
  thread, with no "in parallel" step and no snapshot. The lock is taken once, by
  [`createSyncAccessHandle()`](https://fs.spec.whatwg.org/#api-filesystemfilehandle-createsyncaccesshandle).

So the specs explain why an async read cannot cost what a sync one does. They ask for a thread hop,
a task back and a change check on every read. They say nothing about processes, about registering a
`Blob`, or about opening the file again. The File API carries a note that it still has to "specify
more concretely what reading from a Blob actually does".

## What Chromium does

Paths are under
[`chromium/src` at `a5d6fca5`](https://chromium.googlesource.com/chromium/src/+/a5d6fca5e6ae60af1fa95560ae4b55be21dadf44).

In the tab, for each read:

1. `Blob::slice`, in `third_party/blink/renderer/core/fileapi/blob.cc`, builds the new blob from a
   reference to the old one. That sends `Blob.Clone`, then `BlobRegistry.Register`, to the browser
   process (`third_party/blink/renderer/platform/blob/blob_data.cc`).
2. `Blob::arrayBuffer` starts a `FileReaderLoader`
   (`third_party/blink/renderer/core/fileapi/file_reader_loader.cc`). It creates a data pipe and
   sends `Blob.ReadAll`. It waits for the size, drains the pipe, and resolves the promise on the
   file reading task runner.

In the browser process, for each read:

3. `BlobImpl::ReadAll` (`storage/browser/blob/blob_impl.cc`) creates a reader and asks for the
   size first. `SandboxFileStreamReader::GetLength`
   (`storage/browser/file_system/sandbox_file_stream_reader.cc`) runs a `CreateSnapshotFile`
   operation to find the file. `LocalFileStreamReader::GetLength`
   (`storage/browser/file_system/local_file_stream_reader.cc`) then stats the file on a task runner
   and checks its modification time against the snapshot.
4. The read goes through `LocalFileStreamReader::Open`. It stats and checks the file once more,
   opens it, seeks to the offset and reads. The bytes go back through the data pipe.

Nothing of this is kept for the next read. The next `slice()` registers another blob, and its read
opens the file again.

A sync access handle pays once. `createSyncAccessHandle()` sends `OpenAccessHandle`, and
`FileSystemAccessFileHandleImpl::DidOpenFileAndGetLength`
(`content/browser/file_system_access/file_system_access_file_handle_impl.cc`) hands the open file
to the worker. A `read()` is then `FileSystemAccessRegularFileDelegate::Read`
(`third_party/blink/renderer/modules/file_system_access/file_system_access_regular_file_delegate.cc`),
one positional read in the worker with no message.

## The cost of each part

[`async-read-overhead/`](async-read-overhead/) times one read of 32 KiB at a random offset of a
16 MiB file: `node docs/research/async-read-overhead/run.mjs`. Three fresh Chrome launches. Each
cell is the range, over the launches, of the median of 30 batches of 200 reads.

| Read | µs |
|---|---:|
| OPFS file, `slice().arrayBuffer()` | 194–198 |
| In-memory `Blob`, `slice().arrayBuffer()` | 96–97 |
| OPFS file, `arrayBuffer()` on one slice made once | 155.5–156.5 |
| In-memory `Blob`, `arrayBuffer()` on one slice made once | 57.5–58 |
| OPFS file, `slice()` alone, no read | 12.5–13 |
| OPFS file, `slice().arrayBuffer()` of 64 bytes | 192–193.5 |
| In-memory `Blob`, `slice().arrayBuffer()` of 64 bytes | 94.5–97 |
| OPFS file, `getFile()` before every read | 281.5–283.5 |
| One queued task and a promise, on the same thread | 2 |
| Sync handle, `read()` inside the worker | 1.45–2 |
| Sync handle, asked by `postMessage`, the buffer transferred back | 18–22 |

- **The specs account for about a tenth.** The worker row does what the specs ask of an async
  read: a hop to another thread, the read and a task back. It took 18 to 22 µs.
- **Half of the cost has no file in it.** An in-memory `Blob` runs the same spec steps and took 96
  to 97 µs. That is the price of a blob that lives in the browser process.
- **A new slice costs about 40 µs.** Reading one slice again saved 39 to 40 µs, on the file and in
  memory. 12.5 to 13 µs of it block the calling thread.
- **The file work is the other half.** The OPFS read took about 100 µs more than the in-memory
  one, with the same messages. That is the lookup, the two stats, the open, the seek and the read.
- **The cost is fixed, not per byte.** 64 bytes took as long as 32 KiB.
- **Keep the `File`.** A `getFile()` before every read added 86 µs.

## What was not measured

- Firefox and Safari. A faster async read there would show the same split from the outside.
- The steps in the browser process one by one. A trace with the `Blob` category would time them.
- Chrome on Android.
