import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { destroyDb, openDb, StorageUnavailableError, type Db } from "../src/index.js";
import { ingest, openHarnessDb } from "../src/testing.js";
import { fakeOpfs } from "./fake-opfs.js";
import { endReadWorkers, workerGlobal } from "./read-worker-in-process.js";

const enc = new TextEncoder();
const dec = new TextDecoder();
const key = (i: number) => enc.encode(`k${String(i).padStart(4, "0")}`);
const value = (i: number) => enc.encode(`v${i}`);

/** What `getDirectory()` rejects with in a private window, in the page and in every worker. */
const PRIVATE_WINDOWS = [
  ["Firefox", "SecurityError", "Security error when calling GetDirectory"],
  ["Safari", "UnknownError", "The operation failed for an unknown transient reason (e.g. out of memory)."],
] as const;

const refuses = (name: string, message: string) => () => Promise.reject(new DOMException(message, name));
const safari = refuses(PRIVATE_WINDOWS[1][1], PRIVATE_WINDOWS[1][2]);

let n = 0;
let name = "";
let browsers = 0;
const ports: MessagePort[] = [];
const opened: Db[] = [];

beforeEach(() => {
  name = `opfs-refused-${++n}`;
});

afterEach(async () => {
  for (const db of opened.splice(0)) await db.close();
  endReadWorkers();
  for (const port of ports.splice(0)) port.close();
  vi.unstubAllGlobals();
  await new Promise<void>((resolve) => {
    const req = indexedDB.deleteDatabase(`opfs-lsm-wal/${name}`);
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
});

/**
 * A page whose `navigator.storage.getDirectory()` is `getDirectory`, with
 * IndexedDB, the read worker in process, and a SharedWorker that runs the
 * shipped entry, host/shared-worker.ts, under the same globals. Each call is
 * a new SharedWorker, as after every tab of the origin closed.
 */
async function browser(getDirectory: () => Promise<unknown>): Promise<void> {
  vi.stubGlobal("navigator", { locks: navigator.locks, storage: { getDirectory } });
  vi.stubGlobal("Worker", workerGlobal());
  vi.stubGlobal("onconnect", null);
  const instance = ++browsers;
  await import(/* @vite-ignore */ `../src/host/shared-worker.ts?browser=${instance}`);
  const { onconnect } = globalThis as unknown as { onconnect: (ev: { ports: MessagePort[] }) => void };
  vi.stubGlobal(
    "SharedWorker",
    class extends EventTarget {
      readonly port: MessagePort;
      constructor() {
        super();
        const { port1, port2 } = new MessageChannel();
        ports.push(port1, port2);
        onconnect({ ports: [port2] });
        this.port = port1;
      }
    },
  );
}

/** `openDb`. Where OPFS works, with no reserve, so the host writes no file after the test looks. */
async function open(opfs = false): Promise<Db> {
  const db = await (opfs ? openHarnessDb({ name }) : openDb({ name }));
  opened.push(db);
  return db;
}

async function close(db: Db): Promise<void> {
  opened.splice(opened.indexOf(db), 1);
  await db.close();
}

async function rows(db: Db): Promise<[string, string][]> {
  const out: [string, string][] = [];
  for await (const entry of db.range()) out.push([dec.decode(entry.key), dec.decode(entry.value)]);
  return out;
}

/** The rows `writeRows` leaves. */
const written = (count: number, deleted: number): [string, string][] =>
  Array.from({ length: count }, (_, i) => i)
    .filter((i) => i !== deleted)
    .map((i) => [dec.decode(key(i)), dec.decode(value(i))]);

async function writeRows(db: Db, count: number, deleted: number): Promise<void> {
  await db.batch((tx) => {
    for (let i = 0; i < count; i++) tx.put(key(i), value(i));
  });
  await db.delete(key(deleted));
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** Every key and value of every store of the WAL database. */
async function stored(): Promise<Record<string, [IDBValidKey, unknown][]>> {
  const db = await request(indexedDB.open(`opfs-lsm-wal/${name}`));
  const out: Record<string, [IDBValidKey, unknown][]> = {};
  for (const store of db.objectStoreNames) {
    const tx = db.transaction(store).objectStore(store);
    const [keys, values] = await Promise.all([request(tx.getAllKeys()), request(tx.getAll())]);
    out[store] = keys.map((k, i) => [k, values[i]]);
  }
  db.close();
  return out;
}

describe("openDb where the browser refuses OPFS, as in a private window", () => {
  it.each(PRIVATE_WINDOWS)("opens a new database in %s, and every row is there after a reopen", async (_browser, error, message) => {
    await browser(refuses(error, message));
    const db = await open();
    await writeRows(db, 100, 3);
    expect(dec.decode((await db.get(key(1)))!)).toBe("v1");
    expect(await ingest(db)).toEqual({ generation: 0 });
    await close(db);

    const again = await open();
    expect(await rows(again)).toEqual(written(100, 3));
  });

  it("shares the database between two handles, and a reopen has the rows of both", async () => {
    await browser(safari);
    const one = await open();
    const two = await open();
    await one.put(key(1), value(1));
    await two.sync();
    expect(dec.decode((await two.get(key(1)))!)).toBe("v1");
    await two.put(key(2), value(2));
    await one.sync();
    expect(await rows(one)).toEqual(written(3, 0));
    await close(one);
    await close(two);

    const again = await open();
    expect(await rows(again)).toEqual(written(3, 0));
  });

  it("empties the database at a range delete of every key, and takes writes after it", async () => {
    await browser(safari);
    const db = await open();
    await writeRows(db, 10, 0);
    await db.batch((tx) => tx.deleteRange({}));
    expect(await rows(db)).toEqual([]);
    await db.put(key(5), value(5));
    await close(db);

    const again = await open();
    expect(await rows(again)).toEqual([[dec.decode(key(5)), "v5"]]);
  });

  it("removes the database at destroyDb, closing its handles, and opens it empty after", async () => {
    await browser(safari);
    const db = await open();
    await writeRows(db, 10, 0);
    const closed = new Promise((resolve) => db.changes((e) => e.kind === "closed" && resolve(e.reason)));
    await destroyDb(name);
    expect(await closed).toBe("destroyed");
    expect((await indexedDB.databases()).map((d) => d.name)).not.toContain(`opfs-lsm-wal/${name}`);

    const again = await open();
    expect(await rows(again)).toEqual([]);
    await again.put(key(1), value(1));
    expect(await rows(again)).toEqual([[dec.decode(key(1)), "v1"]]);
  });

  it("does not open a database whose IndexedDB records a manifest, changes nothing, and reads every row once OPFS is back", async () => {
    const root = fakeOpfs();
    await browser(async () => root);
    const db = await open(true);
    await writeRows(db, 100, 3);
    expect((await ingest(db)).generation).toBeGreaterThan(0);
    await close(db);
    const before = { idb: await stored(), files: root.files() };

    await browser(safari);
    const failed = await openDb({ name }).then(
      () => undefined,
      (err: unknown) => err,
    );
    expect(failed).toBeInstanceOf(StorageUnavailableError);
    expect({ idb: await stored(), files: root.files() }).toEqual(before);

    await browser(async () => root);
    expect(await rows(await open(true))).toEqual(written(100, 3));
  });

  it("writes files when getDirectory fails twice with UnknownError and then works, as a transient Safari error does", async () => {
    const root = fakeOpfs();
    let failures = 2;
    await browser(async () => {
      if (failures-- > 0) throw new DOMException(PRIVATE_WINDOWS[1][2], "UnknownError");
      return root;
    });
    const db = await open(true);
    await writeRows(db, 10, 0);
    expect((await ingest(db)).generation).toBeGreaterThan(0);
    expect(Object.keys(root.files()).length).toBeGreaterThan(0);
  });
});
