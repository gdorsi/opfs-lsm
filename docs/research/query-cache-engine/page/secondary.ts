/** The measurements that are not a page load: writes, clean-up, parallel reads and a sign-out. The harness calls these by name. */
import { createQueryPersister } from "@opfs-lsm/tanstack-query";
import { COUNT, OWNER, SIZES, VERSION, keyOf, makeText, slotOf } from "./data.ts";
import { S, sleep } from "./store.ts";

const now = () => performance.timeOrigin + performance.now();
const tx = (db: IDBDatabase, stores: string[], mode: IDBTransactionMode) => db.transaction(stores, mode);
const complete = (t: IDBTransaction) =>
  new Promise<void>((resolve, reject) => {
    t.oncomplete = () => resolve();
    t.onerror = t.onabort = () => reject(t.error);
  });
const request = <T>(r: IDBRequest<T>) =>
  new Promise<T>((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });

function openIdb(name: string): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open(name, 1);
    r.onupgradeneeded = () => ["r", "t", "meta"].forEach((s) => r.result.createObjectStore(s));
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
const dropIdb = (name: string) => new Promise<void>((resolve) => Object.assign(indexedDB.deleteDatabase(name), { onsuccess: resolve, onerror: resolve, onblocked: resolve }));
async function opfsRoot(name: string, create = false) {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(name, { create });
}
async function dropOpfs(name: string) {
  await (await navigator.storage.getDirectory()).removeEntry(name, { recursive: true }).catch(() => undefined);
}
const entries = (folder: FileSystemDirectoryHandle) => (folder as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries();
const chunks = async <T>(items: T[], size: number, run: (item: T) => Promise<unknown>) => {
  for (let i = 0; i < items.length; i += size) await Promise.all(items.slice(i, i + size).map(run));
};

/** The write of the design: a readwrite transaction that reads `epoch`, and puts to r and t only if it matches. */
async function idbPut(db: IDBDatabase, epoch: string, dir: string, slot: string, text: string): Promise<boolean> {
  const t = tx(db, ["r", "t", "meta"], "readwrite");
  let wrote = false;
  const get = t.objectStore("meta").get("epoch");
  get.onsuccess = () => {
    if (get.result !== epoch) return;
    wrote = true;
    t.objectStore("r").put(text, [dir, slot]);
    t.objectStore("t").put(Date.now(), [dir, slot]);
  };
  await complete(t);
  return wrote;
}
async function opfsPut(folder: FileSystemDirectoryHandle, file: string, text: string, open?: Set<FileSystemWritableFileStream>) {
  const writable = await (await folder.getFileHandle(file, { create: true })).createWritable();
  open?.add(writable);
  try {
    await writable.write(text);
    await writable.close();
  } finally {
    open?.delete(writable);
  }
}

// ---- one write per result -------------------------------------------------------------------------------------

/** `reps` rounds of the 20 results written one after another, per engine, the order rotating per round. Ms per write. */
async function writes(reps: number) {
  const out: Record<string, number[][]> = { idb: [], opfs: [], kv: [] };
  await dropIdb("qcw");
  await dropOpfs("qcw");
  const db = await openIdb("qcw");
  const epoch = "e0";
  const dir = `${epoch}.vh.oh`;
  await request(tx(db, ["meta"], "readwrite").objectStore("meta").put(epoch, "epoch"));
  const folder = await (await opfsRoot("qcw", true)).getDirectoryHandle(dir, { create: true });
  const kv = await import("@opfs-lsm/kv");
  await kv.destroyDb("qc-kv-w").catch(() => undefined);
  const cache = createQueryPersister({ name: "qc-kv-w" });
  cache.scope({ version: VERSION, owner: OWNER });
  const texts = Array.from({ length: COUNT }, (_, i) => makeText(i));
  const files = await Promise.all(texts.map((_, i) => S.fileOf(slotOf(i))));
  const engines = ["idb", "opfs", "kv"] as const;
  for (let rep = 0; rep < reps; rep++) {
    for (let k = 0; k < engines.length; k++) {
      const engine = engines[(k + rep) % engines.length]!;
      const row: number[] = [];
      for (let i = 0; i < COUNT; i++) {
        const start = performance.now();
        if (engine === "idb") await idbPut(db, epoch, dir, slotOf(i), texts[i]!);
        else if (engine === "opfs") await opfsPut(folder, files[i]!, texts[i]!);
        else await cache.set(keyOf(i), JSON.parse(texts[i]!));
        row.push(performance.now() - start);
      }
      out[engine]!.push(row);
    }
  }
  db.close();
  return { sizes: SIZES, ...out };
}

// ---- clean-up of n results ------------------------------------------------------------------------------------

const BLOCK = 100;
const VICTIMS = 0.4; // the oldest 20% past maxAge, then the oldest 20% above the cap

/** Seeds n small results, then times the clean-up of the design. The seeding is not timed. */
async function cleanup(engine: "idb" | "opfs", n: number) {
  const text = "x".repeat(1000);
  if (engine === "idb") {
    await dropIdb("qcc");
    const db = await openIdb("qcc");
    const seed = tx(db, ["r", "t"], "readwrite");
    for (let i = 0; i < n; i++) {
      seed.objectStore("r").put(text, ["d", `s${i}`]);
      seed.objectStore("t").put(1_000_000 + ((i * 7919) % n), ["d", `s${i}`]);
    }
    await complete(seed);
    const start = performance.now();
    const t = tx(db, ["r", "t"], "readonly");
    const [keys, times] = await Promise.all([request(t.objectStore("t").getAllKeys()), request(t.objectStore("t").getAll())]);
    const scanned = performance.now();
    const victims = keys.map((key, i) => ({ key, at: times[i] as number })).sort((a, b) => a.at - b.at).slice(0, Math.round(n * VICTIMS));
    const del = tx(db, ["r", "t"], "readwrite");
    for (const { key } of victims) {
      del.objectStore("r").delete(key);
      del.objectStore("t").delete(key);
    }
    await complete(del);
    const end = performance.now();
    const left = await request(tx(db, ["r"], "readonly").objectStore("r").count());
    db.close();
    return { scan: scanned - start, remove: end - scanned, total: end - start, deleted: victims.length, left };
  }
  await dropOpfs("qcc");
  const folder = await (await opfsRoot("qcc", true)).getDirectoryHandle("d", { create: true });
  for (let i = 0; i < n; i += BLOCK) await Promise.all(Array.from({ length: Math.min(BLOCK, n - i) }, (_, j) => opfsPut(folder, `r-${i + j}`, text)));
  const start = performance.now();
  const files: { name: string; at: number }[] = [];
  const handles: [string, FileSystemFileHandle][] = [];
  for await (const [name, handle] of entries(folder)) handles.push([name, handle as FileSystemFileHandle]);
  await chunks(handles, BLOCK, async ([name, handle]) => files.push({ name, at: (await handle.getFile()).lastModified }));
  const scanned = performance.now();
  const victims = files.sort((a, b) => a.at - b.at).slice(0, Math.round(n * VICTIMS));
  await chunks(victims, BLOCK, ({ name }) => folder.removeEntry(name));
  const end = performance.now();
  let left = 0;
  for await (const _ of entries(folder)) left++;
  return { scan: scanned - start, remove: end - scanned, total: end - start, deleted: victims.length, left };
}

// ---- 20 reads, in parallel and one after another ----------------------------------------------------------------

/** Both orders, alternating, on the folder handle `preload` opened. Ms until every text is in hand. */
async function parallel(reps: number) {
  const dir = localStorage.getItem("qc.dir")!;
  const folder = await S.opfs.open(dir);
  const files = (JSON.parse(localStorage.getItem("qc.pages")!)["/app.html"] as { file: string }[]).map((i) => i.file);
  const sequential: number[] = [];
  const together: number[] = [];
  let wrong = 0;
  const verify = (hits: ({ text: string } | undefined)[]) => hits.forEach((hit, i) => hit?.text === makeText(i) || wrong++);
  for (let rep = 0; rep < reps; rep++) {
    for (const order of rep % 2 ? (["together", "sequential"] as const) : (["sequential", "together"] as const)) {
      const start = performance.now();
      let hits;
      if (order === "together") hits = await Promise.all(files.map((file) => S.opfs.readOne(folder, file)));
      else {
        hits = [];
        for (const file of files) hits.push(await S.opfs.readOne(folder, file));
      }
      (order === "together" ? together : sequential).push(performance.now() - start);
      verify(hits);
    }
  }
  return { sequential, together, wrong };
}

// ---- a sign-out while another tab writes ---------------------------------------------------------------------------

const SIGN = "qcs";
type Writer = { stop(): Promise<object> };
let writer: Writer | undefined;

/** A new, empty store with epoch `e0`, for a round. */
async function signSetup(engine: "idb" | "opfs") {
  localStorage.clear();
  const dir = "e0.vh.oh";
  localStorage.setItem(`${SIGN}.dir`, dir);
  if (engine === "idb") {
    await dropIdb(SIGN);
    const db = await openIdb(SIGN);
    await request(tx(db, ["meta"], "readwrite").objectStore("meta").put("e0", "epoch"));
    db.close();
  } else {
    await dropOpfs(SIGN);
    await (await opfsRoot(SIGN, true)).getDirectoryHandle(dir, { create: true });
  }
}

/** Four lanes of 20 KB writes in a loop, until `stop()`. Resolves once writes have landed. */
async function startWriter(engine: "idb" | "opfs") {
  const dir = localStorage.getItem(`${SIGN}.dir`)!;
  const log = { wrote: [] as number[], refused: 0, skipped: 0, errors: {} as Record<string, number>, aborts: 0 };
  let running = true;
  const text = makeText(10).slice(0, 20_000);
  let lanes: Promise<void>[];
  if (engine === "idb") {
    const db = await openIdb(SIGN);
    lanes = Array.from({ length: 4 }, async (_, lane) => {
      for (let n = 0; running; n++) {
        try {
          if (await idbPut(db, dir.split(".")[0]!, dir, `s${lane}-${n % 8}`, text)) log.wrote.push(now());
          else log.refused++;
        } catch (e) {
          log.errors[(e as Error).name] = (log.errors[(e as Error).name] ?? 0) + 1;
        }
      }
    });
  } else {
    const folder = await (await opfsRoot(SIGN)).getDirectoryHandle(dir);
    const open = new Set<FileSystemWritableFileStream>();
    // The design: on the storage event, abort the writables so a delete can go through.
    window.addEventListener("storage", (event) => {
      if (event.key !== `${SIGN}.dir`) return;
      for (const writable of open) {
        log.aborts++;
        writable.abort().catch(() => undefined);
      }
    });
    lanes = Array.from({ length: 4 }, async (_, lane) => {
      for (let n = 0; running; n++) {
        // Once a sign-out starts, nothing may be written: the epoch is read before each write.
        if (localStorage.getItem(`${SIGN}.dir`) !== dir) {
          log.skipped++;
          await sleep(5);
          continue;
        }
        try {
          await opfsPut(folder, `r-${lane}-${n % 8}`, text, open);
          log.wrote.push(now());
        } catch (e) {
          log.errors[(e as Error).name] = (log.errors[(e as Error).name] ?? 0) + 1;
          await sleep(1);
        }
      }
    });
  }
  while (log.wrote.length < 8) await sleep(5);
  writer = {
    async stop() {
      running = false;
      await Promise.all(lanes);
      return log;
    },
  };
  return log.wrote.length;
}
const stopWriter = () => writer!.stop();

/** The sign-out of the design. Times on the epoch clock. */
async function signOut(engine: "idb" | "opfs") {
  const dir = localStorage.getItem(`${SIGN}.dir`)!;
  const next = `${crypto.randomUUID()}.vh.oh`;
  const started = now();
  const errors: Record<string, number> = {};
  let retries = 0;
  if (engine === "idb") {
    const db = await openIdb(SIGN);
    const t = tx(db, ["r", "t", "meta"], "readwrite");
    t.objectStore("meta").put(next.split(".")[0], "epoch");
    t.objectStore("r").clear();
    t.objectStore("t").clear();
    await complete(t);
    localStorage.setItem(`${SIGN}.dir`, next);
    db.close();
  } else {
    localStorage.setItem(`${SIGN}.dir`, next);
    const qc = await opfsRoot(SIGN);
    for (;;) {
      try {
        await qc.removeEntry(dir, { recursive: true });
        break;
      } catch (e) {
        retries++;
        errors[(e as Error).name] = (errors[(e as Error).name] ?? 0) + 1;
        if (retries > 1000) throw e;
        await sleep(2);
      }
    }
  }
  return { started, done: now(), retries, errors };
}

/** What is stored after the sign-out: results in IndexedDB, or files anywhere under the OPFS folder. */
async function survivors(engine: "idb" | "opfs") {
  if (engine === "idb") {
    const db = await openIdb(SIGN);
    const t = tx(db, ["r", "t"], "readonly");
    const counts = [await request(t.objectStore("r").count()), await request(t.objectStore("t").count())];
    db.close();
    return counts[0]! + counts[1]!;
  }
  let files = 0;
  const walk = async (folder: FileSystemDirectoryHandle) => {
    for await (const [, handle] of entries(folder)) {
      if (handle.kind === "directory") await walk(handle as FileSystemDirectoryHandle);
      else files++;
    }
  };
  await walk(await opfsRoot(SIGN));
  return files;
}

Object.assign(window, { writes, cleanup, parallel, signSetup, startWriter, stopWriter, signOut, survivors });
window.__resolve(1);
