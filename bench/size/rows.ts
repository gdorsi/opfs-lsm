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
    budget: 39_128,
    // At import, this row measures 20,294 gzip bytes. Raise it only as a decision: the last raise, 80 bytes, packs the
    // batches of a commit group into few WAL records, which took a Yjs cold open after a burst from 33 to 11 ms.
    importBudget: 20_294,
  },
  {
    id: "docstore",
    kv: true,
    source: `export { collection, defineSchema, openDocStore } from "@opfs-lsm/docstore";`,
    note: "collection, defineSchema and openDocStore, which opens kv",
    budget: 54_746,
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
