import type { FromReader, ToReader } from "./read-protocol.js";

/**
 * Dedicated worker entry: the page's read worker. It holds a read-only sync
 * access handle per run file the page has open, and answers each batch of
 * reads with one message whose buffers it transfers. It reads its globals
 * off `globalThis` so the main tsc build needs no webworker lib.
 */
type SyncHandle = {
  read(into: Uint8Array, options: { at: number }): number;
  close(): void;
};
type FileHandle = { createSyncAccessHandle(options: { mode: "read-only" }): Promise<SyncHandle> };

const scope = globalThis as unknown as {
  onmessage: ((ev: MessageEvent<ToReader>) => void) | null;
  postMessage(message: FromReader, transfer?: Transferable[]): void;
  FileSystemSyncAccessHandle?: { prototype: object };
};

/** Handles by file number. Undefined once resolved: the open failed, and the tab reads that file the async way. */
const handles = new Map<number, Promise<SyncHandle | undefined>>();
/** Directory handles by path, so opening a file costs two calls to the browser process. */
const folders = new Map<string, Promise<FileSystemDirectoryHandle>>();

function folder(path: string): Promise<FileSystemDirectoryHandle> {
  let found = folders.get(path);
  if (!found) {
    found = path
      .split("/")
      .reduce((parent, name) => parent.then((dir) => dir.getDirectoryHandle(name)), navigator.storage.getDirectory());
    folders.set(path, found);
  }
  return found;
}

async function open(m: Extract<ToReader, { kind: "open" }>): Promise<SyncHandle | undefined> {
  try {
    const file = await (await folder(m.folder)).getFileHandle(m.name);
    return await (file as unknown as FileHandle).createSyncAccessHandle({ mode: "read-only" });
  } catch {
    // The folder may have been removed and made again since its handle was kept: the next open looks it up.
    folders.delete(m.folder);
    return undefined;
  }
}

function readOne(handle: SyncHandle | undefined, offset: number, length: number): ArrayBuffer | null {
  if (!handle) return null;
  try {
    const buf = new Uint8Array(length);
    return handle.read(buf, { at: offset }) === length ? buf.buffer : null;
  } catch {
    // The tab reads it the async way, which reports what is wrong with the file.
    return null;
  }
}

async function read(m: Extract<ToReader, { kind: "read" }>): Promise<void> {
  const { at } = m;
  const count = at.length / 3;
  const bytes: (ArrayBuffer | null)[] = new Array(count);
  // Handles that are open answer in this task: only a file still opening waits.
  let pending: Promise<void>[] | undefined;
  for (let i = 0; i < count; i++) {
    const held = handles.get(at[i * 3]!);
    if (!held) {
      bytes[i] = null;
      continue;
    }
    const known = settled.get(held);
    if (known !== PENDING) bytes[i] = readOne(known, at[i * 3 + 1]!, at[i * 3 + 2]!);
    else (pending ??= []).push(held.then((h) => void (bytes[i] = readOne(h, at[i * 3 + 1]!, at[i * 3 + 2]!))));
  }
  if (pending) await Promise.all(pending);
  const transfer: ArrayBuffer[] = [];
  for (const b of bytes) if (b) transfer.push(b);
  scope.postMessage({ kind: "read", id: m.id, bytes }, transfer);
}

const PENDING = Symbol("pending");
/** What each handle promise resolved to, so a read of an open file needs no microtask. */
const settled = new WeakMap<Promise<SyncHandle | undefined>, SyncHandle | undefined | typeof PENDING>();

const supported = "mode" in (scope.FileSystemSyncAccessHandle?.prototype ?? {});

scope.onmessage = ({ data: m }) => {
  if (m.kind === "read") void read(m);
  else if (m.kind === "open") {
    const opening = open(m);
    settled.set(opening, PENDING);
    void opening.then((h) => settled.set(opening, h));
    handles.set(m.file, opening);
  } else {
    const held = handles.get(m.file);
    handles.delete(m.file);
    void (held ?? Promise.resolve(undefined)).then((h) => {
      h?.close();
      scope.postMessage({ kind: "closed", id: m.id });
    });
  }
};

scope.postMessage({ kind: "ready", supported });
