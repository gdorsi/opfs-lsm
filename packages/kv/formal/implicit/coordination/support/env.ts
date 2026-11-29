/** What a check that opens real handles needs in Node: IndexedDB, and the engine read from disk. */
import "fake-indexeddb/auto";
import "../../../../src/testing.js";

export function deleteWal(name: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.deleteDatabase(`opfs-lsm-wal/${name}`);
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
    req.onblocked = () => resolve();
  });
}

export const turn = () => new Promise<void>((r) => setImmediate(r));

export async function turns(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await turn();
}

export const bytes = (s: string) => new TextEncoder().encode(s);
export const text = (b: Uint8Array) => new TextDecoder().decode(b);
