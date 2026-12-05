/** The page's side of each engine: what the entry, the seed and the secondary measurements share. */
import { createQueryPersister, type QueryPersister } from "@opfs-lsm/tanstack-query";
import "./preload.js";
import { COUNT, OWNER, VERSION, keyOf, slotOf } from "./data.ts";

export type Engine = "idb" | "opfs" | "kv" | "kv-settled";
export type Hit = { text: string; storedAt: number };

/** What `preload.js` puts on the window. */
type Store = {
  idb: { open(): Promise<IDBDatabase>; read(db: IDBDatabase, dir: string, slots: string[]): Promise<(Hit | undefined)[]> };
  opfs: { open(dir: string): Promise<FileSystemDirectoryHandle>; readOne(folder: FileSystemDirectoryHandle, file: string): Promise<Hit | undefined> };
  open(engine: Engine, dir: string | null): Promise<IDBDatabase | FileSystemDirectoryHandle>;
  readAll(engine: Engine, store: unknown, dir: string | null, items: { slot: string; file?: string }[]): Promise<(Hit | undefined)[]>;
  listed(): { dir: string | null; items: { slot: string; file?: string }[] };
  run(engine: Engine): Promise<{ hits: (Hit | undefined)[]; t: Record<string, number> }>;
  openOnly(engine: Engine): Promise<{ store: IDBDatabase | FileSystemDirectoryHandle; dir: string | null; t: Record<string, number> }>;
  fileOf(slot: string): Promise<string>;
  sha(text: string): Promise<string>;
};
declare global {
  interface Window {
    qcStore: Store;
    result: Promise<unknown>;
    __resolve(value: unknown): void;
    __inline?: ReturnType<Store["run"]>;
  }
}
export const S = window.qcStore;

export const isKv = (engine: Engine) => engine === "kv" || engine === "kv-settled";
export const kvName = (engine: Engine) => (engine === "kv" ? "qc-kv" : "qc-kv-settled");
export const slots = Array.from({ length: COUNT }, (_, i) => ({ slot: slotOf(i) }));
const scope = { version: VERSION, owner: OWNER };

/** The #577 persister, its `openDb` the default one with two clocks around it. */
export function kvPersister(engine: Engine, t: Record<string, number> = {}, name = kvName(engine)): QueryPersister {
  const cache = createQueryPersister({
    name,
    openDb: async () => {
      t.kvImport = performance.now();
      const kv = await import("@opfs-lsm/kv");
      t.kvImported = performance.now();
      const db = await kv.openDb({ name });
      t.kvOpened = performance.now();
      return db;
    },
  });
  cache.scope(scope);
  return cache;
}

export const kvReads = (cache: QueryPersister) => Promise.all(Array.from({ length: COUNT }, (_, i) => cache.get(keyOf(i))));

/** `[name, start, end]` of what the page fetched, for the split of a cold kv restore. */
export function resources() {
  return performance
    .getEntriesByType("resource")
    .map((e) => [e.name.split("/").pop(), Math.round(e.startTime * 10) / 10, Math.round((e as PerformanceResourceTiming).responseEnd * 10) / 10]);
}

export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
export const frame = () => new Promise<number>((resolve) => {
  const timer = setTimeout(() => resolve(-1), 2000);
  requestAnimationFrame(() => {
    clearTimeout(timer);
    resolve(performance.now());
  });
});
