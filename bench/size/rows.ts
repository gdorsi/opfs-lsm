/**
 * The bundle-size rows: the import an app writes to use each library. Each
 * row becomes an entry of the bench's Vite build; size.ts measures what the
 * bundler emitted for it. `budget` is brotli bytes after open (entry, its
 * static imports, and everything they load later: workers, wasm).
 * `importBudget` is gzip bytes at import: what the row adds to an app's
 * main bundle, and what the main thread parses before the first `openDb`.
 */
export type SizeRow = {
  readonly id: string;
  readonly source: string;
  readonly note: string;
  /** Includes kv: must reach exactly one SharedWorker chunk and one .wasm. */
  readonly kv?: true;
  /** Fail `bench:size --check` and `bench:smoke --check` when brotli-after-open exceeds this many bytes. */
  readonly budget?: number;
  /** Fail the same checks when gzip-at-import exceeds this many bytes. */
  readonly importBudget?: number;
};

export const SIZE_ROWS: readonly SizeRow[] = [
  {
    id: "kv",
    kv: true,
    source: `export { openDb } from "@opfs-lsm/kv";`,
    note: "openDb: main-thread JS + SharedWorker + wasm",
    budget: 39_317,
    // At import, this row measures 20,054 gzip bytes. Raise it only as a decision: the last raise, 80 bytes, packs the
    // batches of a commit group into few WAL records, which took a Yjs cold open after a burst from 33 to 11 ms.
    importBudget: 20_134,
  },
  {
    id: "docstore",
    kv: true,
    source: `export { collection, defineSchema, openDocStore } from "@opfs-lsm/docstore";`,
    note: "collection, defineSchema and openDocStore, which opens kv",
    budget: 54_442,
  },
  {
    id: "tanstack-db",
    kv: true,
    source: `export { collection, defineSchema, openDocStore } from "@opfs-lsm/docstore"; export { docstoreCollectionOptions } from "@opfs-lsm/tanstack-db"; export { createCollection } from "@tanstack/db";`,
    note: "docstore + docstoreCollectionOptions + TanStack DB's createCollection",
    budget: 87_353, // 86,667 measured, plus the 175 bytes of headroom kv and docstore have, plus the 235 of `store.batch` and the 276 of the read worker's span reads
  },
  {
    id: "tanstack-query",
    source: `export { createQueryPersister, queryStore } from "@opfs-lsm/tanstack-query";`,
    note: "createQueryPersister and queryStore, with the query-core functions they call",
    budget: 3_557, // 3,382 measured, plus the 175 bytes of headroom kv and docstore have
  },
  {
    id: "tanstack-query-preload",
    source: `export { preload, queryStore, restore } from "@opfs-lsm/tanstack-query/preload";`,
    note: "the preload entry an app's entry module imports",
    budget: 3_318, // 3,143 measured, plus the 175 bytes of headroom kv and docstore have
  },
  { id: "dexie", source: `export { default } from "dexie";`, note: "Dexie" },
  {
    id: "sqlite",
    source: `export { openBrowserWASQLiteOPFSDatabase } from "@tanstack/browser-db-sqlite-persistence";`,
    note: "SQLite on OPFS (wa-sqlite), as the tracker's SQLite contender opens it",
  },
  { id: "yjs", source: `export * as Y from "yjs";`, note: "yjs alone, to subtract from the two rows below" },
  {
    id: "yjs+kv",
    kv: true,
    source: `export { KvPersistence } from "@opfs-lsm/yjs"; export { openDb } from "@opfs-lsm/kv"; export * as Y from "yjs";`,
    note: "yjs + KvPersistence + kv",
  },
  {
    id: "yjs+y-indexeddb",
    source: `export { IndexeddbPersistence } from "y-indexeddb"; export * as Y from "yjs";`,
    note: "yjs + y-indexeddb",
  },
  {
    id: "automerge-adapter-kv",
    kv: true,
    source: `export { kvStorage } from "@opfs-lsm/automerge"; export { openDb } from "@opfs-lsm/kv";`,
    note: "automerge-repo storage adapter on kv, includes kv",
  },
  {
    id: "automerge-adapter-idb",
    source: `export { IndexedDBStorageAdapter } from "@automerge/automerge-repo-storage-indexeddb";`,
    note: "automerge-repo IndexedDBStorageAdapter",
  },
];
