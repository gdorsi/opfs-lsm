import type { Db } from "../src/index.js";
import { MemoryFs, openHarnessDb, type IngestClient } from "../src/testing.js";

export const MiB = 1024 * 1024;
/** The longest value a record holds itself (`LARGE_VALUE_BYTES`): one byte more is stored apart. */
export const INLINE_MAX = MiB;
export const utf = (s: string) => new TextEncoder().encode(s);

/** `bytes` bytes that differ by `seed` and by place, so a value read back whole and in order is recognized. */
export function bytesOf(bytes: number, seed = 1): Uint8Array {
  const out = new Uint8Array(bytes);
  let x = seed * 2654435761;
  for (let i = 0; i < bytes; i += 251) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    out[i] = x >>> 24;
  }
  out[bytes - 1] = seed;
  return out;
}

/** True when `a` holds the bytes of `b`. A compare of 64 MiB through `expect` would print them on a failure. */
export function same(a: Uint8Array | undefined, b: Uint8Array): boolean {
  if (!a || a.byteLength !== b.byteLength) return false;
  return Buffer.compare(a, b) === 0;
}

let count = 0;
/** A database name no other test of the run uses. */
export function freshName(prefix: string): string {
  return `${prefix}-${process.pid}-${++count}`;
}

export function openLarge(name: string, fs: MemoryFs, options: { ingest?: IngestClient; writerId?: string } = {}): Promise<Db> {
  return openHarnessDb({ name, fs, maxWalBytes: 1 << 30, rowPostMs: 0, ...options });
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

/** `fn` on the `wal` store of database `name`, in a transaction of its own connection. */
export async function withWalStore<T>(name: string, mode: IDBTransactionMode, fn: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await request(indexedDB.open(`opfs-lsm-wal/${name}`));
  try {
    return await request(fn(db.transaction("wal", mode).objectStore("wal")));
  } finally {
    db.close();
  }
}

/** The key `[seq, at]` of every large value the WAL database of `name` stores. */
export async function valueKeys(name: string): Promise<[number, number][]> {
  return (await withWalStore(name, "readonly", (store) => store.getAllKeys(IDBKeyRange.lowerBound([])))) as [number, number][];
}

/** The seqs of the records the WAL database of `name` holds. */
export async function recordSeqs(name: string): Promise<number[]> {
  return (await withWalStore(name, "readonly", (store) => store.getAllKeys(IDBKeyRange.upperBound(Infinity)))) as number[];
}

/**
 * Counts the reads of large values from IndexedDB since the call: each is one `get` of an array key on a `wal`
 * store. Restore the spies (`vi.restoreAllMocks`) to stop it.
 */
export function watchValueReads(spyOn: (object: IDBObjectStore, method: "get") => { mockImplementation(fn: (this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) => IDBRequest): unknown }): { count: number } {
  const reads = { count: 0 };
  const get = IDBObjectStore.prototype.get;
  spyOn(IDBObjectStore.prototype, "get").mockImplementation(function (this: IDBObjectStore, key) {
    if (this.name === "wal" && Array.isArray(key)) reads.count += 1;
    return get.call(this, key);
  });
  return reads;
}
