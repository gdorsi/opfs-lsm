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

const turn = () => new Promise<void>((r) => setImmediate(r));

export async function turns(n: number): Promise<void> {
  for (let i = 0; i < n; i++) await turn();
}

export const bytes = (s: string) => new TextEncoder().encode(s);
export const text = (b: Uint8Array) => new TextDecoder().decode(b);

type WorkerScope = {
  postMessage?: (message: unknown) => void;
  close?: () => void;
  onmessage?: ((ev: { data: unknown }) => void) | null;
};

/**
 * Makes `Worker` start the page's read worker in this process: one copy of
 * src/opfs/read-worker.ts serves every read worker the page starts, and
 * answers reach each of them. Message and file numbers are unique in the
 * page, so a worker takes only its own answers. Each message is handled a
 * task later in the async context it was posted from, so a lock the worker
 * takes for a tab counts as one that tab waits for.
 */
export async function installReadWorker(): Promise<void> {
  const scope = globalThis as WorkerScope;
  const pages = new Set<{ onmessage: ((ev: { data: unknown }) => void) | null }>();
  scope.postMessage = (message) => {
    const data = structuredClone(message);
    setImmediate(() => {
      for (const page of pages) page.onmessage?.({ data });
    });
  };
  scope.close = () => undefined;
  await import("../../../../src/opfs/read-worker.js");
  const handle = scope.onmessage!;
  (globalThis as { Worker?: unknown }).Worker = class {
    onmessage: ((ev: { data: unknown }) => void) | null = null;
    constructor() {
      pages.add(this);
    }
    postMessage(message: unknown): void {
      const data = structuredClone(message);
      setImmediate(() => handle({ data }));
    }
    terminate(): void {
      pages.delete(this);
    }
  };
}
