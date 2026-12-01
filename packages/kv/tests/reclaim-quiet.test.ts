import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocalIngestClient, EngineHost, findBrowserFs, ingest, openBrowserFs, openDbWith } from "../src/testing.js";
import type { Db } from "../src/index.js";
import { holdingFiles, runLock } from "../src/locks.js";
import type { ReadFs } from "../src/opfs/async-fs.js";
import { fakeOpfs, type FakeDir } from "./fake-opfs.js";
import { endReadWorkers, workerGlobal } from "./read-worker-in-process.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const utf = (s: string) => enc.encode(s);

let n = 0;
let NAME = "";
let root: FakeDir;
const open: Db[] = [];

function deleteWal(): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(`opfs-lsm-wal/${NAME}`);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

/** A page in a browser: OPFS, the read worker that holds each tab's run files, and a host that sweeps soon after the database goes quiet. */
beforeEach(() => {
  NAME = `reclaim-quiet-${++n}`;
  root = fakeOpfs();
  vi.stubGlobal("Worker", workerGlobal());
  Object.defineProperty(navigator, "storage", { value: { getDirectory: async () => root }, configurable: true });
});

afterEach(async () => {
  for (const db of open.splice(0)) await db.close();
  endReadWorkers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "storage");
  await deleteWal();
});

const newHost = () => new EngineHost((name) => findBrowserFs(name), { idleFlushMs: 20 });

async function tab(host: EngineHost, writerId: string, wrapFs?: (fs: ReadFs) => ReadFs): Promise<Db> {
  const db = await openDbWith({ name: NAME, writerId, ingest: createLocalIngestClient(host), maxWalBytes: 1e12, reserveBytes: 0, wrapFs });
  open.push(db);
  return db;
}

/** A tab that hears nothing on the BroadcastChannel, so it keeps its generation until it syncs or closes. */
async function deafTab(host: EngineHost, writerId: string, wrapFs?: (fs: ReadFs) => ReadFs): Promise<Db> {
  const g = globalThis as { BroadcastChannel?: unknown };
  const real = g.BroadcastChannel;
  g.BroadcastChannel = undefined;
  try {
    return await tab(host, writerId, wrapFs);
  } finally {
    g.BroadcastChannel = real;
  }
}

/** Three L0 runs: one more flush starts a compaction into L1. Returns their paths. */
async function threeRuns(db: Db): Promise<string[]> {
  for (let i = 0; i < 3; i++) {
    await db.put(utf(`k${i}`), utf(`v${i}`));
    await ingest(db);
  }
  expect(runs("l0/")).toHaveLength(3);
  return runs("l0/");
}

/** The flush that compacts the three runs into L1. The tabs that read them keep them on disk. */
async function compact(db: Db): Promise<void> {
  await db.put(utf("k3"), utf("v3"));
  await ingest(db);
  expect(runs("l1/").length).toBeGreaterThan(0);
}

/** The run files on disk under `dir`, as paths in the database's folder. */
function runs(dir: string): string[] {
  const folder = `opfs-lsm/${NAME}/`;
  return Object.keys(root.files()).flatMap((path) => (path.startsWith(folder + dir) ? [path.slice(folder.length)] : []));
}

async function reads(db: Db, keys = 4): Promise<void> {
  for (let i = 0; i < keys; i++) expect(dec.decode((await db.get(utf(`k${i}`)))!)).toBe(`v${i}`);
}

describe("a quiet database gives back the runs a compaction replaced", () => {
  it("once every tab reads the outputs, with no flush after", async () => {
    const db = await tab(newHost(), "a");
    await threeRuns(db);
    await compact(db);

    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(db);
  });

  it("once a tab on another host than the one that compacted lets go of them", async () => {
    const db = await tab(newHost(), "a");
    const inputs = await threeRuns(db);
    const other = await deafTab(newHost(), "b");
    await compact(db);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runs("l0/")).toEqual(expect.arrayContaining(inputs));

    await other.sync();
    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(other);
  });

  it("once a view that read them ends", async () => {
    const host = newHost();
    const db = await tab(host, "a");
    const inputs = await threeRuns(db);
    const other = await tab(host, "b");
    await other.view(async (snap) => {
      await compact(db);
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(runs("l0/")).toEqual(expect.arrayContaining(inputs));
      expect(dec.decode((await snap.get(utf("k1")))!)).toBe("v1");
    });

    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(other);
  });

  it("once a tab lets go of the reclaim lock it held when the last reader closed them", async () => {
    const host = newHost();
    const db = await tab(host, "a");
    const inputs = await threeRuns(db);
    const other = await tab(host, "b");
    let release = () => {};
    let loading: Promise<void> | undefined;
    await other.view(async () => {
      await compact(db);
      await new Promise<void>((granted) => {
        loading = holdingFiles(NAME, () => {
          granted();
          return new Promise<void>((resolve) => (release = resolve));
        });
      });
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(runs("l0/")).toEqual(expect.arrayContaining(inputs));

    release();
    await loading;
    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(db);
  });

  it("when a tab installs the outputs inside an update whose load it had to retry", async () => {
    const host = newHost();
    const db = await tab(host, "a");
    const inputs = await threeRuns(db);
    let lose = false;
    const other = await deafTab(host, "b", (fs) =>
      Object.assign(Object.create(fs) as ReadFs, {
        open: async (path: string) => {
          if (!lose || !path.startsWith("l1/")) return fs.open(path);
          lose = false;
          return undefined;
        },
      }),
    );
    await compact(db);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runs("l0/")).toEqual(expect.arrayContaining(inputs));

    lose = true;
    await other.update([utf("k1")], (_values, tx) => tx.put(utf("k1"), utf("v1")));
    expect(lose).toBe(false);
    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(other);
  });

  it("when the last tab to read them closes", async () => {
    const host = newHost();
    const db = await tab(host, "a");
    const inputs = await threeRuns(db);
    const other = await deafTab(host, "b");
    await compact(db);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runs("l0/")).toEqual(expect.arrayContaining(inputs));

    await other.close();
    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(db);
  });

  /**
   * The only tab closes while a view still reads the inputs. The view then
   * ends, and the page lets go of them with no host listening.
   */
  async function closedWithView(host: EngineHost): Promise<void> {
    const db = await tab(host, "a");
    const inputs = await threeRuns(db);
    let end = () => {};
    const viewing = db.view(async () => {
      await compact(db);
      await new Promise<void>((resolve) => (end = resolve));
    });
    await vi.waitFor(() => expect(runs("l1/").length).toBeGreaterThan(0));
    await new Promise((resolve) => setTimeout(resolve, 100));
    await db.close();
    end();
    await viewing;
    await vi.waitFor(async () => expect((await navigator.locks.query()).held!.filter((lock) => lock.name!.includes(`:${NAME}:run:`))).toEqual([]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runs("l0/")).toEqual(expect.arrayContaining(inputs));
  }

  it("at the next open, when the only tab closed with a view still reading them", async () => {
    const host = newHost();
    await closedWithView(host);

    const again = await tab(host, "a2");
    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(again);
  });

  it("at the first open of a new host, when the host that compacted is gone", async () => {
    await closedWithView(newHost());

    const again = await tab(newHost(), "a2");
    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(again);
  });

  it("after the next write, when the page that read them died and told no host", async () => {
    const db = await tab(newHost(), "a");
    const inputs = await threeRuns(db);
    let die = () => {};
    const dead = new Promise<void>((resolve) => (die = resolve));
    await Promise.all(
      inputs.map((path) => new Promise<void>((granted) => void navigator.locks.request(runLock(NAME, path), { mode: "shared" }, () => (granted(), dead)))),
    );
    await compact(db);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runs("l0/")).toEqual(expect.arrayContaining(inputs));

    die();
    await db.put(utf("k4"), utf("v4"));
    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(db);
  });

  it("when a host that starts beside another finds a run file no generation lists", async () => {
    const db = await tab(newHost(), "a");
    await threeRuns(db);
    const live = runs("l");
    // What a compaction that crashed before its install leaves behind.
    const orphan = await (await openBrowserFs(NAME)).create("l1/c9.0.sst");
    await orphan.write(utf("orphan"));
    await orphan.finish();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runs("l1/")).toHaveLength(1);

    await tab(newHost(), "b");
    await vi.waitFor(() => expect(runs("l")).toEqual(live));
    await reads(db, 3);
  });
});
