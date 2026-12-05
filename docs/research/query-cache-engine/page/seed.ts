/** Writes the 20 results in each engine's layout, once, before anything is measured. */
import { COUNT, OWNER, VERSION, makeText, slotOf, keyOf } from "./data.ts";
import { createQueryPersister } from "@opfs-lsm/tanstack-query";
import { S, kvName, type Engine } from "./store.ts";

const h8 = async (text: string) => (await S.sha(text)).slice(0, 8);

type Seeded = Record<string, unknown>;

async function resetStorage() {
  localStorage.clear();
  const root = await navigator.storage.getDirectory();
  await root.removeEntry("qc", { recursive: true }).catch(() => undefined);
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase("qc");
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
}

/** `qc.dir` and the page lists, then both file engines. Returns the folder name and its epoch. */
async function seedFiles(): Promise<Seeded> {
  await resetStorage();
  const epoch = crypto.randomUUID();
  const dir = `${epoch}.${await h8(VERSION)}.${await h8(OWNER.join("\0"))}`;
  const items = await Promise.all(Array.from({ length: COUNT }, async (_, i) => ({ slot: slotOf(i), file: await S.fileOf(slotOf(i)) })));
  localStorage.setItem("qc.dir", dir);
  // The list is per page: the app page and the page with the inline script.
  localStorage.setItem("qc.pages", JSON.stringify({ "/app.html": items, "/inline.html": items }));

  const db = await S.idb.open();
  const tx = db.transaction(["r", "t", "meta"], "readwrite");
  tx.objectStore("meta").put(epoch, "epoch");
  items.forEach(({ slot }, i) => {
    tx.objectStore("r").put(makeText(i), [dir, slot]);
    tx.objectStore("t").put(Date.now(), [dir, slot]);
  });
  await new Promise((resolve, reject) => ((tx.oncomplete = resolve), (tx.onerror = reject)));
  db.close();

  const folder = await S.opfs.open(dir).catch(async () => {
    const root = await navigator.storage.getDirectory();
    const qc = await root.getDirectoryHandle("qc", { create: true });
    return qc.getDirectoryHandle(dir, { create: true });
  });
  for (const [i, { file }] of items.entries()) {
    const writable = await (await folder.getFileHandle(file!, { create: true })).createWritable();
    await writable.write(makeText(i));
    await writable.close();
  }
  return { dir, epoch };
}

/** The persister's own writes, then, for `kv-settled`, a flush and every compaction step. */
async function seedKv(engine: Engine): Promise<Seeded> {
  const kv = await import("@opfs-lsm/kv");
  const testing = await import("@opfs-lsm/kv/testing");
  const name = kvName(engine);
  await kv.destroyDb(name).catch(() => undefined);
  let db: Awaited<ReturnType<typeof kv.openDb>> | undefined;
  const cache = createQueryPersister({ name, openDb: async () => (db = await kv.openDb({ name })) });
  cache.scope({ version: VERSION, owner: OWNER });
  for (let i = 0; i < COUNT; i++) await cache.set(keyOf(i), JSON.parse(makeText(i)));
  if (engine === "kv-settled") await testing.settle(db!);
  // What reached OPFS: run files mean the results left the write-ahead log.
  const files: [string, number][] = [];
  const walk = async (folder: FileSystemDirectoryHandle, prefix: string) => {
    for await (const [entry, handle] of (folder as unknown as { entries(): AsyncIterable<[string, FileSystemHandle]> }).entries()) {
      if (handle.kind === "directory") await walk(handle as FileSystemDirectoryHandle, `${prefix}${entry}/`);
      else files.push([prefix + entry, (await (handle as FileSystemFileHandle).getFile()).size]);
    }
  };
  const root = await navigator.storage.getDirectory();
  await walk(await (await root.getDirectoryHandle("opfs-lsm")).getDirectoryHandle(name), `${name}/`).catch(() => undefined);
  return { files: files.length, bytes: files.reduce((sum, [, size]) => sum + size, 0), names: files.map(([f]) => f).slice(0, 12), count: await db!.count() };
}

Object.assign(window, { seedFiles, seedKv });
window.__resolve(1);
