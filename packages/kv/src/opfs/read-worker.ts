import { releasedChannel, runLock } from "../locks.js";
import { spans } from "./coalesce-reads.js";
import type { FromReader, ToReader } from "./read-protocol.js";

/**
 * Dedicated worker entry: the page's read worker. It opens every run file
 * the page's tabs read: it holds the file's shared run lock, and a read-only
 * sync access handle where the browser has one (Chromium), else the file's
 * `File`, read with the async API. It answers each batch of reads with one
 * message whose buffers it transfers. It reads its globals off `globalThis`
 * so the main tsc build needs no webworker lib.
 */
type SyncHandle = {
  read(into: Uint8Array, options: { at: number }): number;
  getSize(): number;
  close(): void;
};
type FileHandle = FileSystemFileHandle & { createSyncAccessHandle(options: { mode: "read-only" }): Promise<SyncHandle> };

const scope = globalThis as unknown as {
  onmessage: ((ev: MessageEvent<ToReader>) => void) | null;
  postMessage(message: FromReader, transfer?: Transferable[]): void;
  close(): void;
  FileSystemSyncAccessHandle?: { prototype: object };
};
const post = scope.postMessage.bind(scope);
const exit = scope.close.bind(scope);

type Open = {
  /** The read fs the file is open for. */
  readonly fs: number;
  readonly handle: FileHandle;
  sync: SyncHandle | undefined;
  file: Promise<File> | undefined;
  /** Lets go of the run lock. Settles once the hosts were told it is free. */
  readonly release: () => Promise<void>;
};

/** Files by number. A promise while the file opens, undefined when it is gone. */
const files = new Map<number, Promise<Open | undefined>>();
/** Settles once every answer and every close started so far did. */
let work = Promise.resolve();
/**
 * Directory handles by read fs and path under `opfs-lsm/`, so opening a file
 * costs one call to the browser process, and two folders share the lookup
 * of their parent. Kept per fs: a folder `destroyDb` removed and a later
 * `openDb` made again is another folder, which a handle of the old one may
 * not reach.
 */
const folders = new Map<string, Promise<FileSystemDirectoryHandle>>();
const syncReads = "mode" in (scope.FileSystemSyncAccessHandle?.prototype ?? {});
/** `opfs-lsm/`, which names no database and no destroy removes. */
let top: Promise<FileSystemDirectoryHandle> | undefined;

function track(task: Promise<unknown> | undefined): void {
  work = Promise.all([work, task]).then(() => undefined);
}

function lsm(): Promise<FileSystemDirectoryHandle> {
  if (!top) {
    const found = (top = Promise.resolve().then(async () => (await navigator.storage.getDirectory()).getDirectoryHandle("opfs-lsm")));
    // Not made yet: the next open looks it up.
    found.catch(() => top === found && (top = undefined));
  }
  return top;
}
// Looked up as the worker starts, before the first open asks: on a phone a lookup takes several ms.
lsm();

function folder(fs: number, path: string): Promise<FileSystemDirectoryHandle> {
  const key = `${fs}/${path}`;
  let found = folders.get(key);
  if (!found) {
    const at = path.lastIndexOf("/");
    found = (at < 0 ? lsm() : folder(fs, path.slice(0, at))).then((dir) => dir.getDirectoryHandle(path.slice(at + 1)));
    folders.set(key, found);
    // A folder not made yet: the next open looks it up, from `opfs-lsm/` again for a database's folder, in case
    // something outside kv removed `opfs-lsm/`.
    found.catch(() => {
      folders.delete(key);
      if (at < 0) top = undefined;
    });
  }
  return found;
}

/**
 * Tells the hosts of `db` that a run lock is free: a sweep that found the
 * run open left it, and no host sees a lock go.
 */
function released(db: string): void {
  const hosts = new BroadcastChannel(releasedChannel(db));
  hosts.postMessage(0);
  hosts.close();
}

/**
 * The lock is taken before the existence check, so a concurrent
 * `removeUnlessOpen` either removes first (the file is gone) or sees it.
 */
async function open(m: Extract<ToReader, { kind: "open" }>): Promise<Open | undefined> {
  const parts = m.path.split("/");
  const name = parts.pop()!;
  const handle = folder(m.fs, [m.db, ...parts].join("/")).then((dir) => dir.getFileHandle(name) as Promise<FileHandle>);
  handle.catch(() => undefined);
  let free!: () => void;
  const held = new Promise<void>((r) => (free = r));
  let told!: Promise<void>;
  const release = () => (free(), told);
  let size = -1;
  try {
    await new Promise<void>((granted, failed) => {
      // The request settles once the lock is gone.
      told = navigator.locks.request(runLock(m.db, m.path), { mode: "shared" }, () => (granted(), held)).then(() => released(m.db), failed);
    });
    const f: Open = { fs: m.fs, handle: await handle, sync: undefined, file: undefined, release };
    if (syncReads && m.sync) f.sync = await f.handle.createSyncAccessHandle({ mode: "read-only" }).catch(() => undefined);
    if (f.sync) size = f.sync.getSize();
    else size = (await (f.file = f.handle.getFile())).size;
    post({ kind: "opened", id: m.id, size });
    return f;
  } catch (err) {
    // The tab sends no close for a file that did not open.
    files.delete(m.id);
    void release();
    post({ kind: "opened", id: m.id, size: -1, error: (err as Error)?.name === "NotFoundError" ? undefined : err });
    return undefined;
  }
}

type Read = { readonly answer: number; readonly offset: number; readonly length: number };

async function readFile(f: Open | undefined, reads: Read[], answers: unknown[]): Promise<void> {
  if (!f) throw new DOMException("file is not open", "InvalidStateError");
  if (f.sync) {
    for (const r of reads) {
      try {
        const buf = new Uint8Array(r.length);
        answers[r.answer] = buf.subarray(0, f.sync.read(buf, { at: r.offset }));
      } catch (err) {
        answers[r.answer] = err;
      }
    }
    return;
  }
  const file = await (f.file ??= f.handle.getFile());
  await Promise.all(
    spans(reads.sort((a, b) => a.offset - b.offset)).map(({ ranges, from, to }) =>
      file
        .slice(from, to)
        .arrayBuffer()
        .then(
          (span) => ranges.forEach((r) => (answers[r.answer] = new Uint8Array(span.slice(r.offset - from, r.offset - from + r.length)))),
          (err: unknown) => ranges.forEach((r) => (answers[r.answer] = err)),
        ),
    ),
  );
}

async function read({ id, at }: Extract<ToReader, { kind: "read" }>): Promise<void> {
  const byFile = new Map<number, Read[]>();
  for (let i = 0; i < at.length; i += 3) {
    const r = { answer: i / 3, offset: at[i + 1]!, length: at[i + 2]! };
    const reads = byFile.get(at[i]!);
    if (reads) reads.push(r);
    else byFile.set(at[i]!, [r]);
  }
  const answers: unknown[] = [];
  await Promise.all(
    [...byFile].map(([file, reads]) =>
      Promise.resolve(files.get(file))
        .then((f) => readFile(f, reads, answers))
        .catch((err: unknown) => reads.forEach((r) => (answers[r.answer] ??= err))),
    ),
  );
  post({ kind: "read", id, bytes: answers }, answers.flatMap((b) => (b instanceof Uint8Array ? [b.buffer as ArrayBuffer] : [])));
}

/** The handle closes before the lock goes: a file with a handle open cannot be removed. */
function close(file: number): void {
  const opening = files.get(file)!;
  files.delete(file);
  track(
    opening.then((f) => {
      f?.sync?.close();
      return f?.release();
    }),
  );
}

function quiesce({ id, fs }: Extract<ToReader, { kind: "quiesce" }>): Promise<void> {
  return Promise.all(
    [...files.values()].map((opening) =>
      opening.then((f) => {
        if (f?.fs !== fs) return;
        f.sync?.close();
        f.sync = undefined;
      }),
    ),
  ).then(() => post({ kind: "done", id }));
}

scope.onmessage = ({ data: m }) => {
  if (m.kind === "open") files.set(m.id, open(m));
  else if (m.kind === "read") {
    // Its reads look their files up first, so a read sent before a close runs before it.
    track(read(m));
    m.close.forEach(close);
  } else if (m.kind === "quiesce") track(quiesce(m));
  else {
    for (const file of files.keys()) close(file);
    void work.then(exit);
  }
};
