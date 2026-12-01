import { runLock } from "../locks.js";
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
  FileSystemSyncAccessHandle?: { prototype: object };
};

type Open = {
  readonly db: string;
  readonly handle: FileHandle;
  sync: SyncHandle | undefined;
  file: Promise<File> | undefined;
  readonly release: () => void;
};

/** Files by number. A promise while the file opens, undefined when it is gone. */
const files = new Map<number, Promise<Open | undefined>>();
/** Directory handles by path, so opening a file costs one call to the browser process. */
const folders = new Map<string, Promise<FileSystemDirectoryHandle>>();
const syncReads = "mode" in (scope.FileSystemSyncAccessHandle?.prototype ?? {});

function folder(path: string): Promise<FileSystemDirectoryHandle> {
  let found = folders.get(path);
  if (!found) {
    found = path.split("/").reduce((parent, name) => parent.then((dir) => dir.getDirectoryHandle(name)), navigator.storage.getDirectory());
    folders.set(path, found);
    // A folder removed and made again since: the next open looks it up.
    found.catch(() => folders.delete(path));
  }
  return found;
}

/**
 * The lock is taken before the existence check, so a concurrent
 * `removeUnlessOpen` either removes first (the file is gone) or sees it.
 */
async function open(m: Extract<ToReader, { kind: "open" }>): Promise<Open | undefined> {
  const parts = m.path.split("/").filter((part) => part && part !== ".");
  const name = parts.pop()!;
  const handle = folder(["opfs-lsm", m.db, ...parts].join("/")).then((dir) => dir.getFileHandle(name) as Promise<FileHandle>);
  handle.catch(() => undefined);
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  let size = -1;
  try {
    await new Promise<void>((granted, failed) => {
      navigator.locks.request(runLock(m.db, m.path), { mode: "shared" }, () => (granted(), held)).catch(failed);
    });
    const f: Open = { db: m.db, handle: await handle, sync: undefined, file: undefined, release };
    if (syncReads) f.sync = await f.handle.createSyncAccessHandle({ mode: "read-only" }).catch(() => undefined);
    if (f.sync) size = f.sync.getSize();
    else size = (await (f.file = f.handle.getFile())).size;
    scope.postMessage({ kind: "opened", id: m.id, size });
    return f;
  } catch (err) {
    release();
    scope.postMessage({ kind: "opened", id: m.id, size, error: (err as Error)?.name === "NotFoundError" ? undefined : err });
    return undefined;
  }
}

/** `length` bytes at `offset`: from the handle in this task, else through the file. */
function readOne(f: Open | undefined, offset: number, length: number): ArrayBuffer | Promise<ArrayBuffer> {
  if (!f) throw new DOMException("file is not open", "InvalidStateError");
  if (f.sync) {
    const buf = new Uint8Array(length);
    const n = f.sync.read(buf, { at: offset });
    return n === length ? buf.buffer : buf.buffer.slice(0, n);
  }
  return (f.file ??= f.handle.getFile()).then((file) => file.slice(offset, offset + length).arrayBuffer());
}

async function read({ id, at }: Extract<ToReader, { kind: "read" }>): Promise<void> {
  const bytes: (ArrayBuffer | Promise<unknown>)[] = [];
  for (let i = 0; i < at.length; i += 3) {
    bytes.push(
      Promise.resolve(files.get(at[i]!))
        .then((f) => readOne(f, at[i + 1]!, at[i + 2]!))
        .catch((err: unknown) => err),
    );
  }
  const answers = await Promise.all(bytes);
  scope.postMessage({ kind: "read", id, bytes: answers }, answers.filter((b): b is ArrayBuffer => b instanceof ArrayBuffer));
}

scope.onmessage = ({ data: m }) => {
  if (m.kind === "read") void read(m);
  else if (m.kind === "open") {
    files.set(m.file, open(m));
  } else if (m.kind === "close") {
    const opening = files.get(m.file);
    files.delete(m.file);
    // The handle closes before the lock goes: a file with a handle open cannot be removed.
    void opening?.then((f) => {
      f?.sync?.close();
      f?.release();
    });
  } else {
    void Promise.all(
      [...files.values()].map((opening) =>
        opening.then((f) => {
          if (f?.db !== m.db) return;
          f.sync?.close();
          f.sync = undefined;
        }),
      ),
    ).then(() => scope.postMessage({ kind: "done", id: m.id }));
  }
};
