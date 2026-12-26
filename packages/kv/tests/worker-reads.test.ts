import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkDbName } from "../src/check.js";
import { ClosedError, CorruptDatabaseError, StorageUnavailableError } from "../src/errors.js";
import { runLock } from "../src/locks.js";
import type { OpenFile, ReadFs } from "../src/opfs/async-fs.js";
import type { ToReader } from "../src/opfs/read-protocol.js";
import { openWorkerReadFs, preloadReadWorker } from "../src/opfs/worker-reads.js";
import { BrowserFile } from "./fake-opfs.js";
import { endReadWorkers, type InProcessReadWorker, readWorkers, workerGlobal } from "./read-worker-in-process.js";

/** A run file of the fake OPFS. `handles` counts the sync access handles open on it. With `sizeFails`, they cannot tell the size. */
type FakeFile = { bytes: Uint8Array<ArrayBuffer>; handles: number; failAt?: number; sizeFails?: boolean };

/** An OPFS folder held in memory, with the read-only sync access handles of Chromium. */
class FakeDir {
  readonly children = new Map<string, FakeDir | FakeFile>();

  async getDirectoryHandle(name: string, opts?: { create?: boolean }): Promise<FakeDir> {
    let child = this.children.get(name);
    if (!child && opts?.create) this.children.set(name, (child = new FakeDir()));
    if (!(child instanceof FakeDir)) throw new DOMException(name, "NotFoundError");
    return child;
  }

  async getFileHandle(name: string) {
    const file = this.children.get(name);
    if (!file || file instanceof FakeDir) throw new DOMException(name, "NotFoundError");
    return {
      getFile: async () => new BrowserFile([file.bytes], name),
      createSyncAccessHandle: async ({ mode }: { mode: string }) => {
        if (mode !== "read-only") throw new DOMException(name, "NoModificationAllowedError");
        file.handles++;
        let open = true;
        return {
          read(into: Uint8Array, { at }: { at: number }): number {
            if (!open) throw new DOMException("the access handle is closed", "InvalidStateError");
            if (at === file.failAt) throw new DOMException("the disk failed", "NotReadableError");
            const part = file.bytes.subarray(at, at + into.byteLength);
            into.set(part);
            return part.byteLength;
          },
          getSize() {
            if (file.sizeFails) throw new DOMException("the disk failed", "InvalidStateError");
            return file.bytes.byteLength;
          },
          close() {
            if (open) file.handles--;
            open = false;
          },
        };
      },
    };
  }

  /** As in the browser, a file with a sync access handle open cannot be removed. */
  async removeEntry(name: string, opts?: { recursive?: boolean }): Promise<void> {
    const child = this.children.get(name);
    if (!child) throw new DOMException(name, "NotFoundError");
    if (child instanceof FakeDir) {
      if (child.children.size && !opts?.recursive) throw new DOMException(name, "InvalidModificationError");
      for (const inner of [...child.children.keys()]) await child.removeEntry(inner, opts);
    } else if (child.handles) throw new DOMException(name, "NoModificationAllowedError");
    this.children.delete(name);
  }
}

let n = 0;
let root: FakeDir;
let DB = checkDbName("worker-reads-0");

/** `opfs-lsm/<db>/`, which `openDb` creates. */
async function folder(db = DB): Promise<FakeDir> {
  return (await root.getDirectoryHandle("opfs-lsm", { create: true })).getDirectoryHandle(db, { create: true });
}

/** Writes run file `path` of `db`, and returns it. */
async function put(path: string, bytes: Uint8Array<ArrayBuffer>, db = DB): Promise<FakeFile> {
  const parts = path.split("/");
  let dir = await folder(db);
  for (const part of parts.slice(0, -1)) dir = await dir.getDirectoryHandle(part, { create: true });
  const file: FakeFile = { bytes, handles: 0 };
  dir.children.set(parts.at(-1)!, file);
  return file;
}

function readFs(db = DB): ReadFs {
  return openWorkerReadFs(db, root.getDirectoryHandle("opfs-lsm", { create: true }) as unknown as Promise<FileSystemDirectoryHandle>);
}

async function opened(fs: ReadFs, path: string): Promise<OpenFile> {
  const file = await fs.open(path);
  expect(file).toBeDefined();
  return file!;
}

/** Whether a host could take the run lock of `path` now, as `removeUnlessOpen` does. */
function lockFree(path: string, db = DB): Promise<boolean> {
  return navigator.locks.request(runLock(db, path), { mode: "exclusive", ifAvailable: true }, (lock) => lock !== null) as Promise<boolean>;
}

function worker(): InProcessReadWorker {
  expect(readWorkers).toHaveLength(1);
  return readWorkers[0]!;
}

const kinds = (w: InProcessReadWorker) => w.received.map((m) => (m as { kind: string }).kind);
const bytes = (...b: number[]) => Uint8Array.from(b);

/** Makes a `FileSystemSyncAccessHandle` global for the next read worker: with `mode`, as Chromium has it, or without. */
function syncAccessHandles(withMode: boolean): void {
  vi.stubGlobal("FileSystemSyncAccessHandle", withMode ? class { get mode() { return "read-only"; } } : class {});
}

beforeEach(() => {
  DB = checkDbName(`worker-reads-${++n}`);
  root = new FakeDir();
  Object.defineProperty(navigator, "storage", { value: { getDirectory: async () => root }, configurable: true });
  vi.stubGlobal("Worker", workerGlobal());
  syncAccessHandles(true);
});

afterEach(() => {
  endReadWorkers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "storage");
});

describe("a read fs over the read worker", () => {
  it("opens a file with its size, reads its bytes, and gives undefined for a file that is gone", async () => {
    await put("r/1.run", bytes(1, 2, 3, 4, 5));
    const fs = readFs();
    const file = await opened(fs, "r/1.run");
    expect(file.size).toBe(5);
    expect(await file.read(1, 3)).toEqual(bytes(2, 3, 4));
    expect(await fs.open("r/2.run")).toBeUndefined();
    expect(await fs.open("gone/2.run")).toBeUndefined();
    file.close();
    await fs.quiesce?.();
  });

  it("closes the sync access handle of a file whose size it cannot read, so the host can remove the file", async () => {
    const run = await put("l0/a.run", bytes(1, 2, 3));
    run.sizeFails = true;
    const fs = readFs();
    await expect(fs.open("l0/a.run")).rejects.toThrow("the disk failed");
    // Opened with its size known, the file loads later, and each failed read loads it again.
    const file = (await fs.open("l0/a.run", 3))!;
    await expect(file.read(0, 3)).rejects.toThrow("the disk failed");
    await expect(file.read(0, 3)).rejects.toThrow("the disk failed");
    expect(run.handles).toBe(0);
    run.sizeFails = false;
    expect(await file.read(0, 3)).toEqual(bytes(1, 2, 3));
    file.close();
    await fs.quiesce?.();
  });

  it("looks up the OPFS root once, as it starts, and each folder once for the files under it", async () => {
    await put("l0/a.run", bytes(1));
    await put("l1/b.run", bytes(2));
    await put("l1/c.run", bytes(3));
    const fromRoot = vi.fn<() => Promise<FakeDir>>(async () => root);
    Object.defineProperty(navigator, "storage", { value: { getDirectory: fromRoot }, configurable: true });
    const fs = readFs();
    const files = await Promise.all(["l0/a.run", "l1/b.run", "l1/c.run"].map((path) => opened(fs, path)));
    expect(await Promise.all(files.map((f) => f.read(0, 1)))).toEqual([bytes(1), bytes(2), bytes(3)]);
    expect(fromRoot).toHaveBeenCalledTimes(1);
    for (const f of files) f.close();
    await fs.quiesce?.();
  });

  it("looks up opfs-lsm again once something outside kv removed it", async () => {
    await put("r/1.run", bytes(1));
    const first = readFs();
    // Holds the worker, so the next fs meets the folder it looked up before.
    const held = readFs();
    (await opened(first, "r/1.run")).close();
    await first.quiesce?.();
    await root.removeEntry("opfs-lsm", { recursive: true });
    await put("r/2.run", bytes(2));
    const fs = readFs();
    expect(await fs.open("r/2.run")).toBeUndefined();
    const file = await opened(fs, "r/2.run");
    expect(await file.read(0, 1)).toEqual(bytes(2));
    file.close();
    await fs.quiesce?.();
    await held.quiesce?.();
  });

  it("starts the worker before the read fs, which then uses it, and ends it once a preload no fs took is let go", async () => {
    await put("r/1.run", bytes(4));
    const preloaded = preloadReadWorker();
    expect(readWorkers).toHaveLength(1);
    const fs = readFs();
    preloaded();
    const file = await opened(fs, "r/1.run");
    expect(await file.read(0, 1)).toEqual(bytes(4));
    expect(readWorkers).toHaveLength(1);
    file.close();
    await fs.quiesce?.();
    await vi.waitFor(() => expect(worker().running).toBe(false));

    const unused = preloadReadWorker();
    expect(readWorkers.at(-1)!.running).toBe(true);
    unused();
    await vi.waitFor(() => expect(readWorkers.at(-1)!.running).toBe(false));
  });

  it("keeps nothing of a file it failed to open, which the tab never closes", async () => {
    // No message shows what the worker holds, so the test keeps every Map made from here on.
    const maps: Map<unknown, unknown>[] = [];
    vi.stubGlobal(
      "Map",
      class extends Map<unknown, unknown> {
        constructor(entries?: Iterable<readonly [unknown, unknown]>) {
          super(entries);
          maps.push(this);
        }
      },
    );
    await put("r/1.run", bytes(1));
    const fs = readFs();
    const file = await opened(fs, "r/1.run");
    expect(await fs.open("r/2.run")).toBeUndefined();
    const [kept, gone] = worker().received.flatMap((m) => ((m as ToReader).kind === "open" ? [(m as { id: number }).id] : []));
    const holding = maps.filter((m) => m.has(kept));
    expect(holding).not.toHaveLength(0);
    expect(holding.filter((m) => m.has(gone))).toEqual([]);

    // A read that names the file still fails.
    const w = worker();
    const answered = new Promise<unknown[]>((resolve) => {
      const page = w.onmessage!;
      w.onmessage = (ev) => (ev.data.id === -1 ? resolve(ev.data.bytes) : page(ev));
    });
    w.postMessage({ kind: "read", id: -1, at: new Float64Array([gone!, 0, 1]), close: [] } satisfies ToReader);
    expect(await answered).toMatchObject([{ name: "InvalidStateError" }]);
    file.close();
    await fs.quiesce?.();
  });

  it("sends the reads issued together as one message, and a failed read rejects only itself", async () => {
    const a = await put("a.run", bytes(1, 2, 3, 4));
    const b = await put("b.run", bytes(5, 6, 7, 8));
    b.failAt = 2;
    const fs = readFs();
    const [fa, fb] = await Promise.all([opened(fs, "a.run"), opened(fs, "b.run")]);
    const reads = [fa.read(0, 2), fb.read(0, 2), fb.read(2, 2), fa.read(2, 2)].map((r) => r.then((v) => v, (err: unknown) => err));
    const [a0, b0, b2, a2] = await Promise.all(reads);
    expect(a0).toEqual(bytes(1, 2));
    expect(b0).toEqual(bytes(5, 6));
    expect(b2).toMatchObject({ name: "StorageUnavailableError", cause: { name: "NotReadableError" } });
    expect(a2).toEqual(bytes(3, 4));
    expect(kinds(worker()).filter((k) => k === "read")).toHaveLength(1);
    expect(a.handles + b.handles).toBe(2);
    fa.close();
    fb.close();
    fs.quiesce?.();
  });

  it("answers a read issued before its file closes", async () => {
    await put("r/1.run", bytes(9, 8, 7));
    const fs = readFs();
    const file = await opened(fs, "r/1.run");
    const read = file.read(0, 3);
    file.close();
    expect(await read).toEqual(bytes(9, 8, 7));
    fs.quiesce?.();
  });

  it("holds the run lock while the file is open, and closes the sync handle before it lets the lock go", async () => {
    const run = await put("r/1.run", bytes(1));
    const fs = readFs();
    const file = await opened(fs, "r/1.run");
    expect(run.handles).toBe(1);
    expect(await lockFree("r/1.run")).toBe(false);

    file.close();
    // What `removeUnlessOpen` does: once it holds the lock, the removal must succeed.
    const removed = navigator.locks.request(runLock(DB, "r/1.run"), { mode: "exclusive" }, async () => {
      await (await (await folder()).getDirectoryHandle("r")).removeEntry("1.run");
      return true;
    });
    expect(await removed).toBe(true);
    expect(run.handles).toBe(0);
    fs.quiesce?.();
  });

  it("closes the handles of the fs that quiesces only: its files keep reading, and its later opens hold no handle", async () => {
    const run = await put("r/1.run", bytes(1, 2, 3));
    const other = await put("r/2.run", bytes(4, 5, 6));
    const fs = readFs();
    const sameDb = readFs();
    const file = await opened(fs, "r/1.run");
    const kept = await opened(sameDb, "r/1.run");
    const keptOther = await opened(sameDb, "r/2.run");
    expect(run.handles).toBe(2);

    await fs.quiesce?.();
    expect(run.handles).toBe(1);
    expect(other.handles).toBe(1);
    expect(await file.read(0, 3)).toEqual(bytes(1, 2, 3));
    expect(await kept.read(0, 3)).toEqual(bytes(1, 2, 3));

    const late = await opened(fs, "r/2.run");
    expect(other.handles).toBe(1);
    expect(await late.read(1, 2)).toEqual(bytes(5, 6));

    for (const f of [file, kept, keptOther, late]) f.close();
    await sameDb.quiesce?.();
    await vi.waitFor(() => expect(worker().running).toBe(false));
    // As `destroyDb` does once every connection closed.
    await root.removeEntry("opfs-lsm", { recursive: true });
  });

  it("opens the files of a folder removed and made again, as destroyDb and a later openDb do, while another fs keeps the worker", async () => {
    await put("r/1.run", bytes(1));
    const other = readFs(checkDbName(`${DB}-other`));
    const before = readFs();
    (await opened(before, "r/1.run")).close();
    await before.quiesce?.();
    await (await root.getDirectoryHandle("opfs-lsm")).removeEntry(DB, { recursive: true });

    await put("r/1.run", bytes(2));
    const after = readFs();
    expect(await (await opened(after, "r/1.run")).read(0, 1)).toEqual(bytes(2));
    expect(worker().running).toBe(true);
    other.quiesce?.();
  });

  describe("of a file the tab knows is there", () => {
    it("holds the run lock without waiting for the file, which it opens once", async () => {
      const run = await put("r/1.run", bytes(1, 2, 3));
      let lift!: () => void;
      const gate = new Promise<void>((r) => (lift = r));
      const lookUp = FakeDir.prototype.getFileHandle;
      const lookUps = vi.spyOn(FakeDir.prototype, "getFileHandle").mockImplementation(async function (this: FakeDir, name) {
        await gate;
        return lookUp.call(this, name);
      });
      const fs = readFs();
      const file = (await fs.open("r/1.run", 3))!;
      expect(file.size).toBe(3);
      expect(await lockFree("r/1.run")).toBe(false);
      const reads = [file.read(0, 1), file.read(1, 2)];
      lift();
      expect(await Promise.all(reads)).toEqual([bytes(1), bytes(2, 3)]);
      expect(lookUps).toHaveBeenCalledTimes(1);
      lookUps.mockRestore();
      expect(run.handles).toBe(1);
      file.close();
      await vi.waitFor(async () => expect(await lockFree("r/1.run")).toBe(true));
      expect(run.handles).toBe(0);
      await fs.quiesce?.();
    });

    it("opens the files no read asks for once it is idle, and closes each before its lock goes", async () => {
      const files = await Promise.all([1, 2, 3].map((i) => put(`r/${i}.run`, bytes(i))));
      const fs = readFs();
      const held = await Promise.all([1, 2, 3].map((i) => fs.open(`r/${i}.run`, 1)));
      await vi.waitFor(() => expect(files.map((f) => f.handles)).toEqual([1, 1, 1]));
      for (const f of held) f!.close();
      await fs.quiesce?.();
      await vi.waitFor(() => expect(worker().running).toBe(false));
      expect(files.map((f) => f.handles)).toEqual([0, 0, 0]);
    });

    it("lets go of a file closed before it was opened, and leaves no handle", async () => {
      const run = await put("r/1.run", bytes(1));
      const fs = readFs();
      (await fs.open("r/1.run", 1))!.close();
      await vi.waitFor(async () => expect(await lockFree("r/1.run")).toBe(true));
      expect(run.handles).toBe(0);
      await fs.quiesce?.();
    });

    it.each([true, false])("fails the reads of one that is gone or has another size as corruption, with read-only handles %s", async (handles) => {
      syncAccessHandles(handles);
      const run = await put("r/1.run", bytes(1, 2, 3));
      const fs = readFs();
      const gone = (await fs.open("r/2.run", 3))!;
      const other = (await fs.open("r/1.run", 2))!;
      // Twice: a failed open is tried again, and leaves no handle behind.
      for (let i = 0; i < 2; i++) {
        await expect(gone.read(0, 1)).rejects.toBeInstanceOf(CorruptDatabaseError);
        await expect(other.read(0, 1)).rejects.toBeInstanceOf(CorruptDatabaseError);
        expect(run.handles).toBe(0);
      }
      gone.close();
      other.close();
      await fs.quiesce?.();
    });

    it("opens it with no handle once its fs quiesced", async () => {
      const run = await put("r/1.run", bytes(1, 2));
      const fs = readFs();
      const before = (await fs.open("r/1.run", 2))!;
      await fs.quiesce?.();
      expect(run.handles).toBe(0);
      const after = (await fs.open("r/1.run", 2))!;
      expect(await before.read(1, 1)).toEqual(bytes(2));
      expect(await after.read(0, 1)).toEqual(bytes(1));
      expect(run.handles).toBe(0);
      before.close();
      after.close();
    });
  });

  it("does not message the worker when a fs that opened nothing quiesces", async () => {
    const fs = readFs();
    expect(fs.quiesce?.()).toBeUndefined();
    expect(kinds(worker())).not.toContain("quiesce");
  });

  it("reads through getFile() where the sync access handle has no mode", async () => {
    syncAccessHandles(false);
    const run = await put("r/1.run", bytes(1, 2, 3, 4));
    const fs = readFs();
    const file = await opened(fs, "r/1.run");
    expect(file.size).toBe(4);
    expect(await file.read(2, 2)).toEqual(bytes(3, 4));
    expect(run.handles).toBe(0);
    expect(await lockFree("r/1.run")).toBe(false);
    file.close();
    fs.quiesce?.();
  });

  describe("through getFile(), one span of the file per run of nearby reads", () => {
    const KiB = 1024;
    const MiB = 1024 * KiB;
    const content = Uint8Array.from({ length: 4 * MiB }, (_, i) => i % 251);
    let file: OpenFile;
    /** Each span the worker read, as offset and length. */
    let spans: [offset: number, length: number][];
    /** The span that holds this offset fails. */
    let failAt: number | undefined;

    beforeEach(async () => {
      syncAccessHandles(false);
      await put("r/1.run", content);
      file = await opened(readFs(), "r/1.run");
      spans = [];
      failAt = undefined;
      const slice = BrowserFile.prototype.slice;
      vi.spyOn(BrowserFile.prototype, "slice").mockImplementation(function (this: BrowserFile, from = 0, to = content.length) {
        spans.push([from, to - from]);
        const blob = slice.call(this, from, to);
        if (failAt !== undefined && from <= failAt && failAt < to) {
          // Fails last, so an error put on another span's reads would stay.
          blob.arrayBuffer = () => new Promise((_, reject) => setTimeout(reject, 20, new DOMException("the disk failed", "NotReadableError")));
        }
        return blob;
      });
    });

    afterEach(() => vi.restoreAllMocks());

    /** Whether `got` is the `length` bytes at `offset`, in a buffer of its own. */
    const isAt = (got: Uint8Array, offset: number, length: number) =>
      got.byteLength === length && got.buffer.byteLength === length && got.every((b, i) => b === content[offset + i]);

    /** The spans that serve `reads`, issued together. */
    async function spansOf(...reads: [offset: number, length: number][]): Promise<typeof spans> {
      spans = [];
      const got = await Promise.all(reads.map(([offset, length]) => file.read(offset, length)));
      expect(got.map((b, i) => isAt(b, ...reads[i]!))).toEqual(reads.map(() => true));
      return spans;
    }

    it("reads through a small gap, in any order, and reads far-apart ranges alone", async () => {
      expect(await spansOf([64 * KiB, 100], [0, 100], [100, 100])).toEqual([[0, 64 * KiB + 100]]);
      expect(await spansOf([0, 100], [128 * KiB + 100, 100])).toEqual([[0, 128 * KiB + 200]]);
      expect(await spansOf([0, 100], [128 * KiB + 101, 100])).toEqual([[0, 100], [128 * KiB + 101, 100]]);
    });

    it("splits a long run of pages so that no span passes 1 MiB, and reads a longer range whole", async () => {
      const pages = Array.from({ length: 96 }, (_, p): [number, number] => [p * 32 * KiB, 32 * KiB]);
      expect(await spansOf(...pages)).toEqual([[0, MiB], [MiB, MiB], [2 * MiB, MiB]]);
      expect(await spansOf([5, 3 * MiB])).toEqual([[5, 3 * MiB]]);
    });

    it("joins the reads of callers that wake on the same promise a few turns apart", async () => {
      const woke = Promise.resolve();
      const caller = async (at: number, turns: number) => {
        await woke;
        for (let i = 0; i < turns; i++) await null;
        return file.read(at, 100);
      };
      await Promise.all([caller(0, 0), caller(100, 1), caller(200, 2)]);
      expect(spans).toEqual([[0, 300]]);
    });

    it("gives every read of a batch the bytes it gets alone, however the ranges overlap or nest", async () => {
      const want = fc.record({
        offset: fc.oneof(fc.integer({ min: 0, max: 512 }), fc.integer({ min: 0, max: (3 * MiB) / 2 })),
        length: fc.oneof(fc.integer({ min: 0, max: 512 }), fc.integer({ min: 0, max: 160 * KiB })),
      });
      await fc.assert(
        fc.asyncProperty(fc.array(want, { minLength: 1, maxLength: 8 }), async (wants) => {
          const got = await Promise.all(wants.map((w) => file.read(w.offset, w.length)));
          expect(wants.findIndex((w, i) => !isAt(got[i]!, w.offset, w.length))).toBe(-1);
        }),
        { numRuns: 100 },
      );
    });

    it("rejects the reads of a failed span and no others", async () => {
      failAt = 3 * MiB;
      const settled = await Promise.allSettled([file.read(0, 100), file.read(3 * MiB, 100), file.read(3 * MiB + 100, 100)]);
      expect(settled).toMatchObject([
        { status: "fulfilled" },
        { status: "rejected", reason: { name: "StorageUnavailableError", cause: { name: "NotReadableError" } } },
        { status: "rejected" },
      ]);
    });
  });

  it("ends the worker once the last fs quiesced and its last file closed, and starts another for the next fs", async () => {
    await put("r/1.run", bytes(1));
    const fs = readFs();
    const idle = readFs();
    const file = await opened(fs, "r/1.run");
    idle.quiesce?.();
    await fs.quiesce?.();
    expect(worker().running).toBe(true);

    file.close();
    await vi.waitFor(() => expect(worker().running).toBe(false));
    expect(await lockFree("r/1.run")).toBe(true);
    await expect(fs.open("r/1.run")).rejects.toBeInstanceOf(ClosedError);

    const next = readFs();
    expect(readWorkers.map((w) => w.running)).toEqual([false, true]);
    expect(await (await opened(next, "r/1.run")).read(0, 1)).toEqual(bytes(1));
  });

  it("rejects what waits on a worker that failed and every later call, and the next fs gets a fresh worker", async () => {
    await put("r/1.run", bytes(1, 2));
    await put("r/2.run", bytes(3, 4));
    const fs = readFs();
    const file = await opened(fs, "r/1.run");
    let release!: () => void;
    // A host holds the run lock, so the open waits in the worker.
    void navigator.locks.request(runLock(DB, "r/2.run"), () => new Promise<void>((r) => (release = r)));
    const waiting = fs.open("r/2.run");
    await vi.waitFor(() => expect(kinds(worker())).toContain("open"));

    worker().fail();
    await expect(waiting).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(file.read(0, 2)).rejects.toBeInstanceOf(StorageUnavailableError);
    await expect(fs.open("r/1.run")).rejects.toBeInstanceOf(StorageUnavailableError);
    expect(worker().running).toBe(false);
    release();

    const next = readFs(checkDbName(`${DB}-next`));
    await put("r/1.run", bytes(7), checkDbName(`${DB}-next`));
    expect(await (await opened(next, "r/1.run")).read(0, 1)).toEqual(bytes(7));
  });
});
