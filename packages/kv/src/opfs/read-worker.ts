import { releasedChannel, runLock } from "../locks.js";
import { spans } from "./spans.js";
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

/** A file that is open to read. */
type Loaded = {
  readonly handle: FileHandle;
  readonly size: number;
  /** Where the file can hold one, until its fs quiesces. */
  sync: SyncHandle | undefined;
  /** What reads go through without `sync`, taken when first needed. */
  file: Promise<File> | undefined;
};

/** A file whose run lock is held. */
type Open = {
  /** The read fs the file is open for. */
  readonly fs: number;
  readonly load: () => Promise<Loaded>;
  /** The `load` that runs or succeeded (`ready`). */
  loaded?: Promise<Loaded> | undefined;
  /** Lets go of the run lock. Settles once the hosts were told it is free. */
  readonly release: () => Promise<void>;
  /** Its fs quiesced: it may hold no sync access handle. */
  quiet: boolean;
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
    const found = (top = (async () => (await navigator.storage.getDirectory()).getDirectoryHandle("opfs-lsm"))());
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

/** Files whose `open` is not answered yet. */
let opening = 0;

/**
 * The lock is taken before the existence check, so a concurrent
 * `removeUnlessOpen` either removes first (the file is gone) or sees it.
 * With `bytes` the tab knows that the file is there, and the lock is the
 * whole open: a large database has many more runs than a first screen reads,
 * and each one costs two calls to the browser process.
 */
async function open(m: Extract<ToReader, { kind: "open" }>): Promise<Open | undefined> {
  const slash = m.path.lastIndexOf("/");
  const dirPath = slash < 0 ? m.db : `${m.db}/${m.path.slice(0, slash)}`;
  const lookUp = () => folder(m.fs, dirPath).then((dir) => dir.getFileHandle(m.path.slice(slash + 1)) as Promise<FileHandle>);
  // While the lock is requested: the file, or the folder of a held one.
  const early = m.bytes === undefined ? lookUp() : undefined;
  (early ?? folder(m.fs, dirPath)).catch(() => undefined);
  opening++;
  let free!: () => void;
  const held = new Promise<void>((r) => (free = r));
  let told!: Promise<void>;
  const release = () => (free(), told);
  try {
    await new Promise<void>((granted, failed) => {
      // The request settles once the lock is gone.
      told = navigator.locks.request(runLock(m.db, m.path), { mode: "shared" }, () => (granted(), held)).then(() => released(m.db), failed);
    });
    const f: Open = {
      fs: m.fs,
      quiet: !m.sync,
      release,
      async load() {
        const handle = await (early ?? lookUp());
        const sync = syncReads && !f.quiet ? await handle.createSyncAccessHandle({ mode: "read-only" }).catch(() => undefined) : undefined;
        try {
          let file: Promise<File> | undefined;
          const size = sync ? sync.getSize() : (await (file = handle.getFile())).size;
          if (size !== (m.bytes ?? size)) throw new DOMException(m.path, "NotFoundError");
          return { handle, size, sync, file };
        } catch (err) {
          // The host cannot remove a file with a handle open.
          sync?.close();
          throw err;
        }
      },
    };
    const size = m.bytes ?? (await ready(f)).size;
    post({ id: m.id, size });
    return f;
  } catch (err) {
    // The tab sends no close for a file that did not open.
    files.delete(m.id);
    void release();
    post({ id: m.id, error: (err as Error)?.name === "NotFoundError" ? undefined : err });
    return undefined;
  } finally {
    if (!--opening) track(loadHeld());
  }
}

/** Loads `f` once. After a load that failed, the next call tries again. */
function ready(f: Open): Promise<Loaded> {
  return (f.loaded ??= f.load().catch((err: unknown) => {
    f.loaded = undefined;
    throw err;
  }));
}

/** Loads the held files no read has asked for, one at a time, so that a read finds a short queue in the browser process. */
async function loadHeld(): Promise<void> {
  for (const [id, file] of files) {
    const f = await file;
    // The next open runs this again.
    if (opening) return;
    // Not one closed meanwhile, whose lock is gone.
    if (f && files.has(id)) await ready(f).catch(() => undefined);
  }
}

type Read = { readonly i: number; readonly offset: number; readonly length: number };

async function readFile(f: Open | undefined, reads: Read[], answers: unknown[]): Promise<void> {
  if (!f) throw new DOMException("file is not open", "InvalidStateError");
  const loaded = await ready(f);
  // Used in the turn that takes it: a quiesce closes it.
  const { sync } = loaded;
  if (sync) {
    for (const r of reads) {
      try {
        const buf = new Uint8Array(r.length);
        answers[r.i] = buf.subarray(0, sync.read(buf, { at: r.offset }));
      } catch (err) {
        answers[r.i] = err;
      }
    }
    return;
  }
  const file = await (loaded.file ??= loaded.handle.getFile());
  await Promise.all(
    spans(reads.sort((a, b) => a.offset - b.offset)).map(({ ranges, from, to }) =>
      file
        .slice(from, to)
        .arrayBuffer()
        .then(
          (span) => {
            for (const r of ranges) answers[r.i] = new Uint8Array(span.slice(r.offset - from, r.offset - from + r.length));
          },
          (err: unknown) => {
            for (const r of ranges) answers[r.i] = err;
          },
        ),
    ),
  );
}

async function read({ id, at }: Extract<ToReader, { kind: "read" }>): Promise<void> {
  const byFile = new Map<number, Read[]>();
  for (let i = 0; i < at.length; i += 3) {
    const r = { i: i / 3, offset: at[i + 1]!, length: at[i + 2]! };
    const reads = byFile.get(at[i]!);
    if (reads) reads.push(r);
    else byFile.set(at[i]!, [r]);
  }
  const answers: unknown[] = [];
  await Promise.all(
    [...byFile].map(([file, reads]) =>
      Promise.resolve(files.get(file))
        .then((f) => readFile(f, reads, answers))
        .catch((err: unknown) => {
          for (const r of reads) answers[r.i] ??= err;
        }),
    ),
  );
  const transfer: Transferable[] = [];
  for (const b of answers) if (b instanceof Uint8Array) transfer.push(b.buffer as ArrayBuffer);
  post({ id, bytes: answers }, transfer);
}

/** The handle closes before the lock goes: a file with a handle open cannot be removed. */
function close(file: number): void {
  const closing = files.get(file)!;
  files.delete(file);
  track(
    closing.then(async (f) => {
      const loaded = await f?.loaded?.catch(() => undefined);
      loaded?.sync?.close();
      return f?.release();
    }),
  );
}

function quiesce({ id, fs }: Extract<ToReader, { kind: "quiesce" }>): Promise<void> {
  return Promise.all(
    [...files.values()].map(async (file) => {
      const f = await file;
      if (f?.fs !== fs) return;
      f.quiet = true;
      const loaded = await f.loaded?.catch(() => undefined);
      if (!loaded) return;
      loaded.sync?.close();
      loaded.sync = undefined;
    }),
  ).then(() => post({ id }));
}

scope.onmessage = ({ data: m }) => {
  switch (m.kind) {
    case "open":
      files.set(m.id, open(m));
      break;
    case "read":
      // Its reads look their files up first, so a read sent before a close runs before it.
      track(read(m));
      m.close.forEach(close);
      break;
    case "quiesce":
      track(quiesce(m));
      break;
    default:
      for (const file of files.keys()) close(file);
      void work.then(exit);
  }
};
