import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocalIngestClient, MeteredHost, findBrowserFs, ingest, openBrowserFs, openHarnessDb, type IngestClient } from "../src/testing.js";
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

/** Quiet or not, it merges L0 at four runs, so a test decides which flush compacts. */
const newHost = (idleFlushMs = 20, maxWalBytes = 1e12) => new MeteredHost(findBrowserFs, { maxWalBytes, idleFlushMs, quietL0Runs: 4 });

async function tab(host: MeteredHost, wrapFs?: (fs: ReadFs) => ReadFs, client: IngestClient = createLocalIngestClient(host)): Promise<Db> {
  const db = await openHarnessDb({ name: NAME, ingest: client, ...(wrapFs && { wrapFs }) });
  open.push(db);
  return db;
}

/**
 * A tab that hears nothing on the BroadcastChannel, so it keeps its
 * generation until it syncs or closes, and posts none of its rows. Its host
 * hears: the watch starts with the channel in place.
 */
async function deafTab(host: MeteredHost, wrapFs?: (fs: ReadFs) => ReadFs): Promise<Db> {
  const g = globalThis as { BroadcastChannel?: unknown };
  const real = g.BroadcastChannel;
  const client = createLocalIngestClient(host);
  const watch: IngestClient["watch"] = (name) => {
    g.BroadcastChannel = real;
    client.watch(name);
    g.BroadcastChannel = undefined;
  };
  g.BroadcastChannel = undefined;
  try {
    return await tab(host, wrapFs, { ...client, watch });
  } finally {
    g.BroadcastChannel = real;
  }
}

/** Hold the reclaim lock as a tab that loads a generation under churn does. Resolves, once it is held, with what lets go of it. */
async function holdReclaimLock(): Promise<() => void> {
  let release = () => {};
  await new Promise<void>((held) => {
    void holdingFiles(NAME, () => {
      held();
      return new Promise<void>((resolve) => (release = resolve));
    });
  });
  return release;
}

/** A run file no generation lists: what a compaction that crashed before its install leaves behind. */
async function orphan(): Promise<void> {
  const file = await (await openBrowserFs(NAME)).create("l1/c9.0.sst");
  await file.write(utf("orphan"));
  await file.finish();
}

/** Long enough for every host to run the pass of a database that went quiet. */
const quietPass = () => new Promise((resolve) => setTimeout(resolve, 100));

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
    const db = await tab(newHost());
    await threeRuns(db);
    await compact(db);

    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(db);
  });

  it("once a tab on another host than the one that compacted lets go of them", async () => {
    const db = await tab(newHost());
    const inputs = await threeRuns(db);
    const other = await deafTab(newHost());
    await compact(db);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(runs("l0/")).toEqual(expect.arrayContaining(inputs));

    await other.sync();
    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(other);
  });

  it("once a view that read them ends", async () => {
    const host = newHost();
    const db = await tab(host);
    const inputs = await threeRuns(db);
    const other = await tab(host);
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
    const db = await tab(host);
    const inputs = await threeRuns(db);
    const other = await tab(host);
    let release = () => {};
    await other.view(async () => {
      await compact(db);
      release = await holdReclaimLock();
    });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(runs("l0/")).toEqual(expect.arrayContaining(inputs));

    release();
    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(db);
  });

  it("once a tab that was inside openDb has opened, and that tab reads every run it found recorded", async () => {
    const host = newHost();
    const db = await tab(host);
    const inputs = await threeRuns(db);
    let lift = () => {};
    let arrived = () => {};
    const gate = new Promise<void>((resolve) => (lift = resolve));
    const waiting = new Promise<void>((resolve) => (arrived = resolve));
    // Stops before it asks for a run lock, with the generation of the inputs read.
    const opening = tab(host, (fs) =>
      Object.assign(Object.create(fs) as ReadFs, {
        open: async (path: string, bytes?: number) => {
          arrived();
          await gate;
          return fs.open(path, bytes);
        },
      }),
    );
    await waiting;
    await compact(db);
    await quietPass();
    expect(runs("l0/")).toEqual(expect.arrayContaining(inputs));

    lift();
    const other = await opening;
    await reads(other);
    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(other);
  });

  it("and a tab that opened the database empty checks the files of its first load, which the open lock no longer keeps", async () => {
    const host = newHost();
    let lift = () => {};
    let arrived = () => {};
    const gate = new Promise<void>((resolve) => (lift = resolve));
    const waiting = new Promise<void>((resolve) => (arrived = resolve));
    const first = await deafTab(host, (fs) =>
      Object.assign(Object.create(fs) as ReadFs, {
        open: async (path: string, bytes?: number) => {
          arrived();
          await gate;
          return fs.open(path, bytes);
        },
      }),
    );
    const db = await tab(host);
    await threeRuns(db);
    const syncing = first.sync();
    await waiting;
    await compact(db);
    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));

    lift();
    await syncing;
    await reads(first);
  });

  it("when a tab installs the outputs inside an update whose load it had to retry", async () => {
    const host = newHost();
    const db = await tab(host);
    const inputs = await threeRuns(db);
    let lose = false;
    const other = await deafTab(host, (fs) =>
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
    const db = await tab(host);
    const inputs = await threeRuns(db);
    const other = await deafTab(host);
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
  async function closedWithView(host: MeteredHost): Promise<void> {
    const db = await tab(host);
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

    const again = await tab(host);
    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(again);
  });

  it("at the first open of a new host, when the host that compacted is gone", async () => {
    await closedWithView(newHost());

    const again = await tab(newHost());
    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(again);
  });

  it("after the next write, when the page that read them died and told no host", async () => {
    const db = await tab(newHost());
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
    const db = await tab(newHost());
    await threeRuns(db);
    const live = runs("l");
    await orphan();
    await quietPass();
    expect(runs("l1/")).toHaveLength(1);

    await tab(newHost());
    await vi.waitFor(() => expect(runs("l")).toEqual(live));
    await reads(db, 3);
  });

  it("when a tab opens on a host that lost its last tab, beside a host that never stopped", async () => {
    const db = await tab(newHost());
    await threeRuns(db);
    const live = runs("l");
    const host = newHost();
    const first = await tab(host);
    await quietPass();
    await first.close();
    await quietPass();
    await orphan();
    await quietPass();
    expect(runs("l1/")).toHaveLength(1);

    await tab(host);
    await vi.waitFor(() => expect(runs("l")).toEqual(live));
    await reads(db, 3);
  });

  it("once a tab lets go of them after the host that compacted lost its last tab", async () => {
    const db = await tab(newHost());
    const inputs = await threeRuns(db);
    const other = await deafTab(newHost());
    await quietPass();
    await compact(db);
    await quietPass();
    expect(runs("l0/")).toEqual(expect.arrayContaining(inputs));
    await db.close();

    await other.sync();
    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await reads(other);
  });

  it("when the host that compacted lost its last tab before it could sweep, and no tab read them", async () => {
    const idle = await deafTab(newHost());
    const host = newHost();
    const db = await deafTab(host);
    // What the host does by itself once the WAL passes its limit: no tab loads what it publishes.
    const flush = () => host.ingest(NAME, true);
    for (let i = 0; i < 3; i++) {
      await db.put(utf(`k${i}`), utf(`v${i}`));
      await flush();
    }
    const inputs = runs("l0/");
    expect(inputs).toHaveLength(3);
    await quietPass();
    const release = await holdReclaimLock();
    await db.put(utf("k3"), utf("v3"));
    await flush();
    expect(runs("l1/").length).toBeGreaterThan(0);
    expect(runs("l0/")).toEqual(expect.arrayContaining(inputs));
    await db.close();
    release();

    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
    await idle.sync();
    await reads(idle);
  });

  it("after a range delete of every key by a tab that then closed, once a view of another host's tab ends", async () => {
    // A host that waits long enough to hear the flush and the delete before it looks again.
    const other = await tab(newHost(300));
    await new Promise((resolve) => setTimeout(resolve, 400));
    const db = await tab(newHost());
    await db.put(utf("k0"), utf("v0"));
    await ingest(db);
    await other.sync();
    const files = runs("l");
    expect(files).toHaveLength(1);
    await other.view(async (snap) => {
      await db.batch((tx) => tx.deleteRange({}));
      await ingest(db);
      await db.close();
      expect(runs("l")).toEqual(files);
      expect(dec.decode((await snap.get(utf("k0")))!)).toBe("v0");
    });

    await vi.waitFor(() => expect(runs("l")).toEqual([]));
    expect(await other.get(utf("k0"))).toBeUndefined();
  });
});

describe("a quiet database gives back the runs a range delete hides", () => {
  it("after a lone delete of every key, with no flush asked", async () => {
    const db = await openHarnessDb({ name: NAME, ingest: createLocalIngestClient(newHost(20, 800)) });
    open.push(db);
    await threeRuns(db);
    await db.batch((tx) => tx.deleteRange({}));

    await vi.waitFor(() => expect([...runs("l0/"), ...runs("l1/")]).toEqual([]));
    expect(await db.get(utf("k0"))).toBeUndefined();
  });
});

describe("a quiet database whose hosts have looked once", () => {
  it("gets no further pass while a view still reads the replaced runs and nothing else happens", async () => {
    const hosts = [newHost(), newHost()];
    const db = await tab(hosts[0]!);
    const inputs = await threeRuns(db);
    const other = await tab(hosts[1]!);
    const io = () => Promise.all(hosts.map(async (host) => (await host.stats(NAME)).fs));
    await other.view(async () => {
      await compact(db);
      // Ten quiet waits with no file read: a host that kept looking would list the folder in each.
      await vi.waitFor(async () => {
        const before = await io();
        await new Promise((resolve) => setTimeout(resolve, 200));
        expect(await io()).toEqual(before);
      }, 2000);
      expect(runs("l0/")).toEqual(expect.arrayContaining(inputs));
    });

    await vi.waitFor(() => expect(runs("l0/")).toEqual([]));
  });

  it("gets no pass after a flush that replaced no run", async () => {
    const host = newHost();
    const db = await tab(host);
    await quietPass();
    await db.put(utf("k0"), utf("v0"));
    await ingest(db);
    const before = (await host.stats(NAME)).fs;
    await quietPass();
    expect((await host.stats(NAME)).fs).toEqual(before);
  });
});
