import { IndexeddbPersistence } from "y-indexeddb";
import type * as Y from "yjs";
import { defineContender } from "../../core/types.ts";
import type { YjsBinding } from "../../core/families.ts";

/**
 * y-indexeddb has no flush: a readwrite transaction on its store completes after every update written before it.
 * Like kv's flush, it costs nothing when no update came since the last one.
 */
function flushOf(persistence: IndexeddbPersistence, doc: Y.Doc): { flush(): Promise<void>; idle(): Promise<void> } {
  let dirty = false;
  let barrier: Promise<void> = Promise.resolve();
  doc.on("update", (_update: Uint8Array, origin: unknown) => {
    if (origin !== persistence) dirty = true;
  });
  /** A transaction that completes after every transaction on the store created before it, the library's merge included. */
  const idle = () => {
    dirty = false;
    barrier = new Promise((resolve, reject) => {
      const tx = persistence.db!.transaction("updates", "readwrite");
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
    });
    return barrier;
  };
  return { flush: () => (dirty ? idle() : barrier), idle };
}

export default defineContender({
  family: "yjs",
  durability: "idb-default",
  fastPath: "y-indexeddb: one IndexedDB database per doc, one transaction per update, trim at 500",
  engine: false,
  async open(name) {
    const live = new Set<YjsBinding>();
    return {
      async attach(docName, doc) {
        const dbName = `${name}/${docName}`;
        const persistence = new IndexeddbPersistence(dbName, doc);
        await persistence.whenSynced;
        const { flush, idle } = flushOf(persistence, doc);
        const binding: YjsBinding = {
          flush,
          idle,
          async detach() {
            live.delete(binding);
            await flush();
            await persistence.destroy();
          },
        };
        live.add(binding);
        return binding;
      },
      settle: async () => {},
      stats: async () => undefined,
      close: async () => {
        for (const binding of [...live]) await binding.detach();
      },
    };
  },
});
