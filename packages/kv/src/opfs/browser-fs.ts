import type { AsyncFs, FileWrites, FileWriter, FolderFs, OpenFile, RemovableFolder } from "./async-fs.js";
import { checkDbName, type DbName } from "../check.js";
import { hasErrorName, StorageUnavailableError, unavailable } from "../errors.js";
import { runLock } from "../locks.js";

type Root = FileSystemDirectoryHandle | Promise<FileSystemDirectoryHandle>;
/** Finds the folder at a path under one root. "" is the root itself. */
type FindDir = (path: string) => Promise<FileSystemDirectoryHandle>;

/** The folder `path` is in, and its name there. */
function split(path: string): [folder: string, name: string] {
  const at = path.lastIndexOf("/");
  return [path.slice(0, Math.max(at, 0)), path.slice(at + 1)];
}

/**
 * Finds folders under `root`, and keeps each one found: a lookup costs a trip
 * to the browser process. Only `destroyDb` removes a folder, after every
 * handle on the database closed, and no host keeps a BrowserFs past one
 * operation, so a handle stays good as long as it is used.
 */
function dirsOf(root: Root): FindDir {
  const dirs = new Map<string, Promise<FileSystemDirectoryHandle>>();
  const find: FindDir = (path) => {
    if (!path) return Promise.resolve(root);
    let found = dirs.get(path);
    if (!found) {
      const [parent, name] = split(path);
      found = find(parent).then((dir) => dir.getDirectoryHandle(name));
      dirs.set(path, found);
      // Not made yet: the next call looks it up again.
      found.catch(() => dirs.delete(path));
    }
    return found;
  };
  return find;
}

async function fileIn(find: FindDir, path: string): Promise<FileSystemFileHandle> {
  const [folder, name] = split(path);
  return (await find(folder)).getFileHandle(name);
}

/**
 * Manifest reads and listings of the OPFS folder `opfs-lsm/<dbName>/`. A
 * tab opens run files through its read worker (worker-reads.ts), the host
 * through `BrowserFs.open`. `root` can be a lookup still running: every call
 * waits for it.
 */
export function readFolder(root: Root, find: FindDir = dirsOf(root)): FolderFs {
  return {
    async read(path, offset, length) {
      try {
        const file = await (await fileIn(find, path)).getFile();
        return new Uint8Array(await file.slice(offset, offset + length).arrayBuffer());
      } catch (err) {
        if (hasErrorName(err, "NotFoundError")) return undefined;
        throw err;
      }
    },
    async list(path) {
      try {
        const handle = await find(path);
        const names: string[] = [];
        const iter = (handle as FileSystemDirectoryHandle & { entries(): AsyncIterableIterator<[string, FileSystemHandle]> }).entries();
        for await (const [name] of iter) names.push(name);
        return names;
      } catch (err) {
        // A folder where the browser refuses OPFS (`opfsRoot`) holds no file.
        if (hasErrorName(err, "NotFoundError") || err instanceof StorageUnavailableError) return [];
        throw err;
      }
    },
  };
}

/** The folder at `path`, made when missing, unless it is the root. Kept out of `dirsOf`: the page makes no folder, so its bundle need not carry this. */
async function makeDir(find: FindDir, path: string): Promise<FileSystemDirectoryHandle> {
  try {
    return await find(path);
  } catch (err) {
    if (!path || !hasErrorName(err, "NotFoundError")) throw err;
    const [parent, name] = split(path);
    return (await makeDir(find, parent)).getDirectoryHandle(name, { create: true });
  }
}

/** What the DOM lib leaves off a file handle: sync access, which it gives to a dedicated Worker only, and `move`. */
type StagedHandle = FileSystemFileHandle & {
  createSyncAccessHandle(): Promise<SyncAccess>;
  move(dir: FileSystemDirectoryHandle, name: string): Promise<void>;
};

/** The first spec made all but `write` asynchronous, and older browsers return promises, so each call is awaited. */
type SyncAccess = {
  truncate(size: number): void | Promise<void>;
  write(bytes: Uint8Array, options: { at: number }): number;
  flush(): void | Promise<void>;
  close(): void | Promise<void>;
};

/**
 * The adapter the host uses: reads, and the writes. A file is published
 * whole, by the `close` of a `createWritable()`, or by the rename of a staged
 * file where `writes` says so.
 */
export class BrowserFs implements AsyncFs {
  readonly read: FolderFs["read"];
  readonly list: FolderFs["list"];
  readonly #find: FindDir;
  readonly #dbName: DbName;
  readonly #writes: FileWrites;

  constructor(root: Root, dbName: DbName, writes: FileWrites) {
    this.#find = dirsOf(root);
    ({ read: this.read, list: this.list } = readFolder(root, this.#find));
    this.#dbName = dbName;
    this.#writes = writes;
  }

  /**
   * An open file is a shared Web Lock per path, held across tabs and
   * workers of the origin, so the host deletes a run only when no reader
   * holds it.
   */
  async open(path: string): Promise<OpenFile | undefined> {
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    // Looked up while the lock is requested. `getFile` below is the
    // existence check, and it runs once the lock is held.
    const handle = fileIn(this.#find, path);
    handle.catch(() => undefined);
    await new Promise<void>((granted, failed) => {
      navigator.locks
        .request(runLock(this.#dbName, path), { mode: "shared" }, () => {
          granted();
          return held;
        })
        .catch(failed);
    });
    let file: File;
    try {
      file = await (await handle).getFile();
    } catch (err) {
      release();
      if (hasErrorName(err, "NotFoundError")) return undefined;
      throw err;
    }
    return { size: file.size, read: async (offset, length) => new Uint8Array(await file.slice(offset, offset + length).arrayBuffer()), close: release };
  }

  async removeUnlessOpen(path: string): Promise<boolean> {
    return await navigator.locks.request(
      runLock(this.#dbName, path),
      { mode: "exclusive", ifAvailable: true },
      async (lock) => {
        if (!lock) return false;
        await ignoreNotFound(this.remove(path));
        return true;
      },
    );
  }

  async remove(path: string): Promise<void> {
    const [folder, name] = split(path);
    await (await this.#find(folder)).removeEntry(name);
  }

  create(path: string): Promise<FileWriter> {
    return this.#writes === "staged" ? this.#stage(path) : this.#writable(path);
  }

  /** Default createWritable: new staged version, no keepExistingData. */
  async #writable(path: string): Promise<FileWriter> {
    const [folder, name] = split(path);
    const file = await (await makeDir(this.#find, folder)).getFileHandle(name, { create: true });
    const writable = await file.createWritable();
    return {
      write: (bytes) => writable.write(bytes as Uint8Array<ArrayBuffer>),
      finish: () => writable.close(),
      abort: () => writable.abort(),
    };
  }

  /**
   * Where OPFS has no `createWritable()`. The staged file takes the name
   * Chrome's `createWritable()` leaves after a crash, so what removes those
   * removes a staged file a crash left, and the next write of `path` writes
   * over it. The handle locks the staged file, so a step that fails closes
   * and removes it: the host writes a refused file again at once.
   */
  async #stage(path: string): Promise<FileWriter> {
    const [folder, name] = split(path);
    const dir = await makeDir(this.#find, folder);
    const swap = `${name}.crswap`;
    const handle = (await dir.getFileHandle(swap, { create: true })) as StagedHandle;
    let access: SyncAccess | undefined;
    let at = 0;
    // A step that failed has removed the staged file already, and an abort after it resolves, as a writable's does.
    const abort = async (): Promise<void> => {
      await access?.close();
      await ignoreNotFound(dir.removeEntry(swap));
    };
    const orAbort = async (step: () => unknown): Promise<void> => {
      try {
        await step();
      } catch (err) {
        await abort().catch(() => undefined);
        throw err;
      }
    };
    await orAbort(async () => {
      access = await handle.createSyncAccessHandle();
      await access.truncate(0);
    });
    return {
      write: (bytes) =>
        orAbort(() => {
          let written = 0;
          try {
            written = access!.write(bytes, { at });
          } catch (err) {
            // Safari fails a write no byte of which fits with InvalidStateError: it wrote none.
            if (!hasErrorName(err, "InvalidStateError")) throw err;
          }
          at += written;
          // A full disk writes the part that fits, and is a refusal like a full quota.
          if (written < bytes.byteLength) throw new DOMException("short write", "QuotaExceededError");
        }),
      finish: () =>
        orAbort(async () => {
          // On disk before the rename, so a power loss leaves the whole file or none.
          await access!.flush();
          await access!.close();
          await handle.move(dir, name);
        }),
      abort,
    };
  }
}

/**
 * How this worker writes an OPFS file. Where the browser refuses OPFS, it
 * writes none. With `createWritable()` it writes that way. Without, it
 * writes one scratch file in `opfs-lsm/` as the host would, and answers
 * "staged" only when the byte reads back under the final name. The spec
 * gives sync access handles to dedicated Workers only and Safari 18.6 also
 * gives them to a SharedWorker, so whether one works here is found by
 * trying. The scratch name is this worker's own: a second handle on one
 * file is refused.
 */
export async function fileWrites(): Promise<FileWrites> {
  const parent = openParent();
  if (await parent.then(() => false, (err: unknown) => err instanceof StorageUnavailableError)) return "none";
  const writable: unknown = globalThis.FileSystemFileHandle?.prototype.createWritable;
  if (writable) return "writable";
  const fs = new BrowserFs(parent, "" as DbName, "staged");
  const name = `probe-${Math.random()}`;
  try {
    const writer = await fs.create(name);
    await writer.write(new Uint8Array(1));
    await writer.finish();
    if ((await fs.read(name, 0, 2))?.byteLength === 1) return "staged";
  } catch {
    // No sync access handle here, or no rename: the host writes no file.
  } finally {
    await fs.remove(name).catch(() => undefined);
  }
  return "none";
}

/** The refusal that counted, with the `navigator.storage` it came from. */
let refusal: { storage: StorageManager; error: StorageUnavailableError } | undefined;

/**
 * The OPFS root. Where the browser refuses OPFS to the context, as Firefox
 * (`SecurityError`) and Safari (`UnknownError`) do in a private window, it
 * rejects with `StorageUnavailableError`. A folder under a refused root is
 * there and holds no file: it lists nothing, and every file call rejects.
 * Safari also names a transient failure `UnknownError`, and a refusal opens a
 * database without the files it may have, so a refusal counts only when
 * every one of `tries` meets one, and then for the rest of the context.
 */
async function opfsRoot(tries = 3): Promise<FileSystemDirectoryHandle> {
  const storage = navigator.storage;
  if (refusal?.storage === storage) throw refusal.error;
  try {
    return await storage.getDirectory();
  } catch (err) {
    if (!hasErrorName(err, "SecurityError") && !hasErrorName(err, "UnknownError")) throw err;
    if (--tries) {
      await new Promise((resolve) => setTimeout(resolve, 50));
      return opfsRoot(tries);
    }
    throw (refusal = { storage, error: unavailable("OPFS", err) }).error;
  }
}

/** `opfs-lsm/`, the folder that holds every database's folder, created when missing. It names no database. */
export async function openParent(): Promise<FileSystemDirectoryHandle> {
  return (await opfsRoot()).getDirectoryHandle("opfs-lsm", { create: true });
}

/** The full adapter, creating the folder as `openDb` does. Tests and proofs only: the host finds the folder with `findBrowserFs`. */
export async function openBrowserFs(name: string): Promise<BrowserFs> {
  const dbName: DbName = checkDbName(name);
  return new BrowserFs(await (await openParent()).getDirectoryHandle(dbName, { create: true }), dbName, "writable");
}

/** `opfs-lsm/` and `opfs-lsm/<name>/`, or undefined when either does not exist. Creates nothing. */
async function findFolder(dbName: DbName): Promise<[FileSystemDirectoryHandle, FileSystemDirectoryHandle] | undefined> {
  try {
    const lsm = await (await opfsRoot()).getDirectoryHandle("opfs-lsm");
    return [lsm, await lsm.getDirectoryHandle(dbName)];
  } catch (err) {
    if (hasErrorName(err, "NotFoundError")) return undefined;
    throw err;
  }
}

/**
 * `opfs-lsm/<name>/` if it exists, else undefined. Creates nothing, not even
 * `opfs-lsm/`. Where the browser refuses OPFS, the folder is there, on the
 * refused root. The SharedWorker resolves the folder with it at the start of
 * every operation.
 */
export async function findBrowserFs(dbName: DbName, writes: FileWrites): Promise<BrowserFs | undefined> {
  try {
    const found = await findFolder(dbName);
    return found && new BrowserFs(found[1], dbName, writes);
  } catch (err) {
    if (!(err instanceof StorageUnavailableError)) throw err;
    const root = Promise.reject(err);
    root.catch(() => undefined);
    return new BrowserFs(root, dbName, writes);
  }
}

async function ignoreNotFound(removal: Promise<void>): Promise<void> {
  try {
    await removal;
  } catch (err) {
    if (!hasErrorName(err, "NotFoundError")) throw err;
  }
}

/** The folder `destroyDb` removes, found as `findBrowserFs` finds it. Where the browser refuses OPFS, there is none. */
export async function findRemovableBrowserFs(dbName: DbName): Promise<RemovableFolder | undefined> {
  const found = await findFolder(dbName).catch((err: unknown) => {
    if (err instanceof StorageUnavailableError) return undefined;
    throw err;
  });
  if (!found) return undefined;
  const [parent, root] = found;
  return {
    ...readFolder(root),
    async removeFolder() {
      await ignoreNotFound(root.removeEntry("m", { recursive: true }));
      await ignoreNotFound(parent.removeEntry(dbName, { recursive: true }));
    },
  };
}
