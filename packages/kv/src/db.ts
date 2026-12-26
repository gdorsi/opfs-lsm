import { Backpressure, memtableCaps, type MemtableCaps } from "./backpressure.js";
import { successor } from "./bytes.js";
import {
  CheckedBatch,
  checkDbName,
  checkKey,
  type BatchOp,
  type CheckedKey,
  type DbName,
} from "./check.js";
import {
  CommitError,
  CorruptDatabaseError,
  OpfsLsmError,
  StorageFullError,
  StorageUnavailableError,
  closed as throwClosed,
  constraint,
  corrupt,
  isQuota,
  unavailable,
} from "./errors.js";
import { createPortIngestClient, dedicatedHost } from "./host/port-client.js";
import type { BusMessage, IngestClient, StorageFull } from "./host/protocol.js";
import { storageFullResponder } from "./storage-full.js";
import { removeDatabase } from "./destroy.js";
import { holdingFiles, holdPin, layersChannel, openLock, withLock } from "./locks.js";
import { ROW_POST_MS, rowPost, type RowPost } from "./row-post.js";
import { decodeOps, openTabWal, resolveOps, rowValid, type Appended, type TabWal, type WalRow, type WalTail } from "./idb/wal.js";
import { reconcileOpen } from "./recover.js";
import { GENERATION_NONE, SEQ_ZERO, nextSeq, type Generation, type Seq } from "./seq.js";
import { Memtable, type LargeOf, type MemRow, type WalRecord } from "./store/memtable.js";
import { Miss, ReadSet, type Entry, type Maybe } from "./store/cursor.js";
import { coalesced, serial } from "./turns.js";
import type { OpenFile, ReadFs, RemovableFolder } from "./opfs/async-fs.js";
import { findRemovableBrowserFs, openParent } from "./opfs/browser-fs.js";
import { openWorkerReadFs, preloadReadWorker } from "./opfs/worker-reads.js";
import { loadGeneration, manifestNumbers, runsOfCopy, type GenerationMeta } from "./store/generation.js";
import { NO_MARKS, type Marks } from "./store/marks.js";
import { countOf, keysReader, pointGet, runLevels, withValues, type Decode, type RunLevel } from "./store/read.js";
import { ADMIT_PROBATION, DEFAULT_CACHE_BYTES, PageCache } from "./store/page-cache.js";
import { SstReader } from "./store/sst-reader.js";
import { rangeScan, scanStep, viewSnapshot, type ViewSnapshot } from "./view.js";
import type { ChangeEvent, ChangeListener } from "./changes.js";

/** Public open options. */
export type OpenOptions = {
  readonly name: string;
  /**
   * Bytes of run files this tab keeps in memory: cached data blocks and
   * Bloom filters. Default 256 MiB, at least 1 MiB. It does not cover the
   * block indexes of the manifest, the memtable, or values
   * handed to the caller. Each `openDb` has its own budget.
   */
  readonly cacheBytes?: number;
};

/** What a test or a bench sets of a tab, on top of the public options. The host has its own (`HostOptions`). */
export type OpenKnobs = {
  /** Replaces `ROW_POST_MS`. At 0 every row is posted when it lands, so a simulation owns all the timing. */
  readonly rowPostMs?: number;
  /**
   * Bytes this tab's memtable may hold: the rows written and not yet flushed
   * to OPFS, counted as key bytes, value bytes and an estimate per row.
   * Default 16 MiB, at least 1 MiB. At 7/8 of it the tab asks the host to
   * flush and keeps writing. At the limit a write waits for that flush.
   */
  readonly memtableBytes?: number;
};

/** The least `cacheBytes` takes. It floors the tab's read cache only: merges run in the host. */
const MIN_CACHE_BYTES = 1024 * 1024;

/**
 * What an open runs on: where this tab reads the run files and who flushes
 * them. `openDb` passes the browser's, and `@opfs-lsm/kv/testing` builds one
 * from a test's options.
 */
type OpenParts = {
  readonly fs: ReadFs;
  /** Closed with the handle. */
  readonly ingest: IngestClient;
};

export type Range = {
  /** Inclusive. Bounds are in key order whichever way `reverse` points. */
  readonly start?: Uint8Array;
  /** Exclusive. */
  readonly endExclusive?: Uint8Array;
  /** At most this many entries, taken in scan order, so the largest keys with `reverse`. */
  readonly limit?: number;
  /**
   * Pass over this many entries, in scan order, before the first one. `limit`
   * counts from there. An entry passed over is not copied.
   */
  readonly offset?: number;
  /**
   * Scan from the largest key down. Yields the keys of the forward scan in
   * descending order. To page backward, pass the last key seen as
   * `endExclusive`.
   */
  readonly reverse?: boolean;
  /**
   * Keep only puts whose current value contains every one of these byte
   * strings. Run blocks are matched in place, so a record with no match
   * allocates nothing. `limit` counts matches.
   */
  readonly valueContains?: readonly Uint8Array[];
};

/** `start` inclusive, `endExclusive` exclusive, either open. `prefixBound` returns one. */
export type KeyBounds = {
  readonly start?: Uint8Array;
  readonly endExclusive?: Uint8Array;
};

export type DeleteRangeOptions = {
  /**
   * Remove only rows last written at or before this seq: a write's ack, a
   * `view`'s `snap.seq`, a change event's seq. Default: every row written
   * before this batch. Either way it stops below this batch's own seq, so a
   * range delete never removes its batch's writes.
   */
  readonly through?: number;
};

/**
 * Each op copies its bytes when it is called, so the caller may reuse a
 * buffer for the next op. A tx used after its callback returned throws
 * `ConstraintError`.
 */
export interface BatchTx {
  put(key: Uint8Array, value: Uint8Array): void;
  delete(key: Uint8Array): void;
  /**
   * Every row in `bounds` last written at or before `through` reads as
   * absent from this batch on, in every tab, and older versions of those
   * keys with it. One op whatever the range holds: it leaves no tombstone
   * per key. `ConstraintError` when `start` is not below `endExclusive`.
   */
  deleteRange(bounds: KeyBounds, options?: DeleteRangeOptions): void;
}

/** The `tx` of an `update`: a batch that also reads. */
export interface UpdateTx extends BatchTx {
  /**
   * The values of more keys, in the order of `keys`, in the same state as
   * the `values` of the update: for a key the body learns only from what it
   * read. A value this tab holds in memory comes back at once. For any
   * other, this run of `body` ends here: `read` throws, kv loads the values
   * and runs `body` again. A run that ended so never counts, even when
   * `body` caught what `read` threw.
   */
  read(keys: readonly Uint8Array[]): (Uint8Array | undefined)[];
}

export interface Db {
  /** The name passed to `openDb`. */
  readonly name: string;
  /**
   * A copy of the value. Every read hands out copies of keys and values, and
   * a copy of 65 bytes to 1 KiB is a view of a buffer shared with other copies, as Node's
   * Buffer pool makes them: read it through `byteOffset`, a multiple of 8,
   * and `byteLength`. Posting or storing it clones the whole shared buffer,
   * and transferring that buffer detaches the other copies, so `slice()` it
   * before you post, store, transfer or keep it.
   */
  get(key: Uint8Array): Promise<Uint8Array | undefined>;
  /**
   * `get` of every key, in the order of `keys`, as one read: every key sees
   * the same writes, and the pages they lack load together. With `decode`, a
   * value is not copied: `decode` gets the bytes where they are stored and
   * returns what to keep, so it must neither change them nor keep them.
   */
  getMany(keys: readonly Uint8Array[]): Promise<(Uint8Array | undefined)[]>;
  getMany<T>(keys: readonly Uint8Array[], decode: Decode<T>): Promise<(T | undefined)[]>;
  /** Resolves with the WAL seq of the record, as `batch` does. */
  put(key: Uint8Array, value: Uint8Array): Promise<number>;
  /** Resolves with the WAL seq of the record, as `batch` does. */
  delete(key: Uint8Array): Promise<number>;
  /**
   * `build` runs synchronously. Promise resolves after the shared IDB WAL
   * commit, with the seq of the record that holds it, which the writes this
   * handle issued in the same turn can share. A batch with no ops writes
   * nothing and resolves with the seq this handle has applied through.
   * Other tabs see the write when its BroadcastChannel message arrives, a
   * moment after the ack, or after their next `sync()`.
   */
  batch(build: (tx: BatchTx) => void): Promise<number>;
  /**
   * Read `keys` and write as one step: `body` runs synchronously with the
   * values, in the order of `keys`, and its writes commit only if no other
   * write landed since they were read. `tx.read` reads more keys in that
   * same state. So there is no conflict to handle, and concurrent updates
   * lose nothing. `body` usually runs once. It runs again when another
   * write landed between its read and its commit, when it writes nothing or
   * throws, and when the browser refuses the write for lack of space: three
   * times at most. It also runs again each time `tx.read` has to load a
   * value. Only its last run counts, so keep it free of side effects. The
   * updates of one handle run one at a time, in call order.
   */
  update<T>(
    keys: readonly Uint8Array[],
    body: (values: readonly (Uint8Array | undefined)[], tx: UpdateTx) => T,
  ): Promise<T>;
  range(range?: Range): AsyncIterable<Entry>;
  /** How many entries `range` would yield, `limit` included, without copying them. */
  count(range?: Range): Promise<number>;
  /**
   * Read-only snapshot of every record through `snap.seq`.
   * Writes that commit during the callback are invisible to `snap`.
   */
  view<T>(body: (snap: ViewSnapshot) => Promise<T> | T): Promise<T>;
  /**
   * Subscribe to every WAL record this handle applies, with its ops, from
   * this tab and from other tabs, in seq order (`ChangeEvent`). Returns an
   * unsubscribe function.
   */
  changes(listener: ChangeListener): () => void;
  /**
   * Called when the browser refused a write and kv removed its reserve, or
   * could not write it back. Free about `full.need` bytes with ordinary
   * writes: deletes free space once a flush and a compaction hold them, and
   * the reserve is their room. Only the handle holding the Web Lock
   * `opfs-lsm-full/<name>` is called, and not again before a flush holds
   * what the handlers wrote. Returns unsubscribe.
   */
  onStorageFull(handler: (full: StorageFull) => Promise<void>): () => void;
  /**
   * Catch up to every write acked before the call, from any tab. Other tabs'
   * writes otherwise arrive over BroadcastChannel, a moment after their ack.
   */
  sync(): Promise<void>;
  close(): Promise<void>;
}

function hasOpfs(): boolean {
  return typeof navigator !== "undefined" && typeof navigator.storage?.getDirectory === "function";
}

/**
 * Every key that starts with the raw bytes `prefix`. For a prefix made by
 * `encodeTuple`, use `tupleBounds` from `@opfs-lsm/kv/tuple`. This one also
 * returns the keys where the prefix's last string goes on with U+0000.
 */
export function prefixBound(prefix: Uint8Array): {
  start: Uint8Array;
  endExclusive?: Uint8Array;
} {
  const start = checkKey(prefix);
  const end = successor(start);
  return end === undefined ? { start } : { start, endExclusive: end };
}

/** What `@opfs-lsm/kv/testing` reads from an open Db. */
type DbInternals = {
  readonly name: DbName;
  readonly wal: TabWal;
  readonly fs: ReadFs;
  readonly ingestClient: IngestClient;
  readonly cache: PageCache;
  readonly mem: Memtable;
  flush(waitForCompaction: boolean): Promise<{ generation: number }>;
};

type DbInternalsTuple = readonly [
  name: DbName,
  wal: TabWal,
  fs: ReadFs,
  ingestClient: IngestClient,
  cache: PageCache,
  mem: Memtable,
  flush: (waitForCompaction: boolean) => Promise<{ generation: number }>,
];

const internals = new WeakMap<Db, DbInternalsTuple>();

/** Throws for a Db this package did not open. */
export function dbInternals(db: Db): DbInternals {
  const own = internals.get(db);
  if (own) {
    const [name, wal, fs, ingestClient, cache, mem, flush] = own;
    return { name, wal, fs, ingestClient, cache, mem, flush };
  }
  throw new Error("db was not opened by @opfs-lsm/kv");
}

export async function openDb(options: OpenOptions): Promise<Db> {
  return openOn(options, onOpfs(workerIngest));
}

/** The `prepare` of `openOn` for a database in OPFS whose handle takes `ingestOf(name)` as its ingest client. */
export function onOpfs(ingestOf: (name: DbName) => IngestClient): () => (name: DbName) => OpenParts {
  return () => {
    // Before the open lock: a page that is not a secure context has no Web Locks either.
    // A page with SharedWorker also has Worker, which `openDb` starts where SharedWorker is missing.
    if (typeof Worker === "undefined" || !hasOpfs()) throw new StorageUnavailableError("Worker/OPFS unavailable");
    // `opfs-lsm/` names no database, so its lookup runs while the lock is requested.
    const parent = openParent();
    parent.catch(() => undefined);
    const preloaded = preloadReadWorker();
    return (name) => {
      try {
        return { ingest: ingestOf(name), fs: openWorkerReadFs(name, parent) };
      } finally {
        preloaded();
      }
    };
  };
}

/**
 * A client of the package SharedWorker for `name`, or of a dedicated Worker
 * running the same script where the page has no SharedWorker or OPFS no
 * `createWritable()`. The handle that takes it closes it.
 */
function workerIngest(name: DbName): IngestClient {
  // The URL stays inline in the constructor: bundlers (Vite, webpack 5)
  // only emit a worker chunk for this exact shape. Built in a helper, Vite
  // treated it as a plain asset and inlined the unbundled entry as a
  // data: URL whose relative imports could not resolve.
  return createPortIngestClient(
    dedicatedHost()
      ? () => new Worker(new URL("./host/shared-worker.js", import.meta.url), { type: "module", name: `opfs-lsm:${name}` })
      : new SharedWorker(new URL("./host/shared-worker.js", import.meta.url), { type: "module", name: `opfs-lsm:${name}` }),
  );
}

/**
 * Remove database `name`: every handle on it, in every tab and this one,
 * closes with a `closed` change event whose reason is "destroyed", then its
 * rows, its OPFS folder and its IndexedDB database go. It does not open the
 * database, so it also removes one that `openDb` refuses as corrupt. On a
 * name with nothing stored it creates nothing and starts no SharedWorker.
 * Once it resolves, no removed row comes back, even after a power loss.
 * Waits for a flush or compaction step already running, and for every
 * handle to close.
 */
export async function destroyDb(name: string): Promise<void> {
  return destroyDbWith({ name });
}

/** `destroyDb` on a given folder: with `fs`, that fs is the folder to remove. */
export async function destroyDbWith(options: { readonly name: string; readonly fs?: RemovableFolder | undefined }): Promise<void> {
  const name = checkDbName(options.name);
  const fs = options.fs;
  if (typeof indexedDB === "undefined" || (!fs && !hasOpfs())) {
    throw new StorageUnavailableError("destroyDb needs IndexedDB and navigator.storage.getDirectory");
  }
  await removeDatabase(name, fs ? async () => fs : () => findRemovableBrowserFs(name));
}

/**
 * The open path of `openDb` and `@opfs-lsm/kv/testing`. `prepare` runs once
 * the options are checked, before the open lock is requested, and the
 * function it returns builds the parts under the lock.
 */
export async function openOn(
  options: OpenOptions & OpenKnobs,
  prepare: () => (name: DbName) => OpenParts,
): Promise<Db> {
  const name = checkDbName(options.name);
  // Held until the open resolves, so `destroyDb` never meets a half-done open (design.md, "Removing"), and the host
  // frees no large value under an open that has not pinned its first state yet (`pinsOf`).
  try {
    const connect = prepare();
    return await withLock(openLock(name), () => openStores(name, options, connect(name)), "shared");
  } catch (cause) {
    // What is left raw is a browser API that is there and refused: OPFS, the SharedWorker or IndexedDB.
    if (!(cause instanceof DOMException)) throw cause;
    throw isQuota(cause) ? new StorageFullError("storage is full", { cause }) : unavailable("the browser's storage", cause);
  }
}

async function openStores(
  name: DbName,
  options: OpenOptions & OpenKnobs,
  parts: OpenParts,
): Promise<Db> {
  const { fs: tabFs, ingest } = parts;
  const caps = memtableCaps(options.memtableBytes);
  // What the catch below closes: the Db once it exists, else the WAL and an owned port.
  let heldWal: TabWal | undefined;
  let heldDb: OpenedDb | undefined;
  const head: HeadStart = { files: new Map() };
  headStart(tabFs, head).catch(() => undefined);
  try {
    const wal = await openTabWal(
      name,
      () => (heldDb ? heldDb[3]("destroyed") : tabFs.quiesce?.()),
      () => ingest.makeRoom(name),
    );
    heldWal = wal;
    // Pairs the WAL with a manifest before the first read or write resolves.
    // Nothing checks that the recorded manifest's runs are there: a read finds one gone (`readFailed`).
    const recovering = reconcileOpen(wal, tabFs, () => ingest.repair(name));
    recovering.catch(() => undefined);
    const cacheBytes = options.cacheBytes ?? DEFAULT_CACHE_BYTES;
    // A comparison, not Math.max: NaN gets the minimum too.
    const cache = new PageCache(cacheBytes > MIN_CACHE_BYTES ? cacheBytes : MIN_CACHE_BYTES);
    const opened = createDb(
      name,
      wal,
      tabFs,
      cache,
      ingest,
      caps,
      options.rowPostMs ?? ROW_POST_MS,
    );
    heldDb = opened;
    await opened[1](recovering, head);
    opened[2]();
    return opened[0];
  } catch (err) {
    if (heldDb) await heldDb[0].close();
    else {
      ingest.close();
      heldWal?.close();
      void tabFs.quiesce?.();
    }
    throw err;
  } finally {
    // The files no load took close, and the head start opens no more.
    head.taken = true;
    head.manifest = undefined;
    for (const file of head.files.values()) file.then((f) => f?.close()).catch(() => undefined);
    head.files.clear();
  }
}

/** A batch to append: its ops, and the bytes of its large puts (`CheckedBatch`). */
type Batch = Pick<CheckedBatch, "ops" | "large">;

/** The batch `build` chose. `read` answers the `tx.read` of an update. A batch has none. */
function collectBatch(
  build: (tx: UpdateTx) => unknown,
  read?: UpdateTx["read"],
): Batch {
  const batch = new CheckedBatch();
  let open = true;
  // A build that catches a check error still rejects the whole batch.
  let failure: { readonly error: unknown } | undefined;
  const live = () => {
    if (!open) constraint("tx closed");
  };
  const add = (op: BatchOp) => {
    live();
    try {
      batch.add(op);
    } catch (error) {
      failure ??= { error };
      throw error;
    }
  };
  let ret: unknown;
  try {
    ret = build({
      put: (key, value) => add({ type: "put", key, value }),
      delete: (key) => add({ type: "del", key }),
      deleteRange: (bounds, options) =>
        add({ type: "deleteRange", start: bounds.start, endExclusive: bounds.endExclusive, through: options?.through }),
      read: (keys) => {
        live();
        return read!(keys);
      },
    });
  } finally {
    open = false;
  }
  if (typeof (ret as { then?: unknown } | undefined)?.then === "function") constraint("sync callback required");
  if (failure) throw failure.error;
  return batch;
}

/** An open run file and the number of `Layers` that list it. */
type Run = {
  readonly path: string;
  readonly file: OpenFile;
  readonly reader: SstReader;
  layers: number;
};

/**
 * One generation's runs. `refs` counts its holders: the `installed` and
 * `loaded` slots, each open view, each live scan or count, and each get
 * that waits for a page. The last release lets go of its runs, so the host
 * may delete their files, and of its pin, so the host may free the large
 * values only it reaches.
 */
type Layers = {
  readonly generation: Generation;
  /**
   * The state's pin. `through` is the memtable's `ingestedThrough` it was
   * pinned at: with `generation` it names the state every holder of these
   * layers reads. `unpin` lets go of it. Absent on the state a handle starts
   * with, which the open lock covers.
   */
  readonly pin?: { readonly through: Seq; readonly unpin: () => void };
  readonly runs: readonly Run[];
  /** The readers as scan sources, newest first. */
  readonly levels: readonly RunLevel[];
  /** The manifest's marks: the range deletes its runs may still hold covered versions for. */
  readonly marks: Marks;
  refs: number;
};

/**
 * What an open reads of the newest manifest in `m/` while IndexedDB opens,
 * for the load of that generation to take: IndexedDB names the generation,
 * and in a cold tab it answers after the folder does. Nothing here decides
 * anything. A load of another generation reads its own files.
 */
type HeadStart = {
  generation?: Generation;
  /** Until a load takes it. */
  manifest?: Promise<GenerationMeta | undefined> | undefined;
  /** Open files of the manifest's runs, each until a load takes it. */
  readonly files: Map<string, Promise<OpenFile | undefined>>;
  /** A load asked, or the open ended: nothing more is opened. */
  taken?: boolean;
};

async function headStart(fs: ReadFs, head: HeadStart): Promise<void> {
  const [newest] = await manifestNumbers(fs);
  if (newest === undefined || head.taken) return;
  head.generation = newest;
  const meta = await (head.manifest = loadGeneration(fs, newest));
  if (!meta || head.taken) return;
  for (const { path, bytes } of meta.runs) {
    const file = fs.open(path, bytes);
    file.catch(() => undefined);
    head.files.set(path, file);
  }
}

/** Tries under the reclaim lock: each failure means files really are gone. */
const GENERATION_RETRIES = 8;
/** How long a failed read waits for the host. A worker that died after it loaded never answers. */
const REPAIR_WAIT_MS = 5_000;
/** Why a catch-up or write attempt must run again: "behind" when another load installed a newer generation, "gone" when a file of the tail's generation is missing. */
type Retry = "behind" | "gone";

function finished<T>(step: T | Retry): step is T {
  return step !== "behind" && step !== "gone";
}
const GENERATION_GONE = "generation runs missing";

let handles = 0;

type CloseReason = Extract<ChangeEvent, { kind: "closed" }>["reason"];

type OpenedDb = readonly [
  db: Db,
  boot: (recovering: Promise<boolean>, head: HeadStart) => Promise<void>,
  watch: () => void,
  closeWith: (reason: CloseReason) => Promise<void>,
];

/**
 * Reads come from this tab's memtable over the installed SST generation and
 * touch IndexedDB only to load a large value. The memtable is always an exact WAL prefix, and the
 * installed generation never holds seqs past it, so every read sees the
 * state after one WAL prefix. Other tabs' writes arrive over BroadcastChannel.
 */
function createDb(
  name: DbName,
  wal: TabWal,
  fs: ReadFs,
  cache: PageCache,
  ingestClient: IngestClient,
  caps: MemtableCaps,
  rowPostMs: number,
): OpenedDb {
  /** What every close returns, once one started. */
  let closed: Promise<void> | undefined;
  const handle = handles++;
  /**
   * The loader of the large value under `[seq, at]`, for the memtable and
   * every run. It goes through the page cache, which shares one load between
   * the reads that ask for it together and hands it to their `ReadSet`s, but
   * keeps no large value: each operation reads it from IndexedDB once. Its
   * cache key is a string, which no page's key is, and names this handle:
   * a read of another database started inside this one's attempt shares
   * its `ReadSet`, and seqs repeat across databases.
   */
  const largeOf: LargeOf = (seq, at) => () => cache.lookup(`${handle}.${seq}.${at}`, ADMIT_PROBATION, () => wal.large(seq, at));
  const mem = new Memtable(largeOf);
  let installed: Layers = {
    generation: GENERATION_NONE,
    runs: [],
    levels: [],
    marks: NO_MARKS,
    refs: 1,
  };
  /** The newest generation loaded and not yet installed. */
  let loaded: Layers | undefined = undefined;
  /** Settles once the host looked at the files, after a read found one broken (`readFailed`). Unset when it could not look. */
  let repaired: Promise<void> | undefined = undefined;
  /** Open runs of every held generation by path. Paths are immutable, so a hit never goes stale. */
  const openRuns = new Map<string, Run>();
  /** Read the tail and catch up to it. After close the connection is gone, and as in `follow` there is nothing to catch up. */
  const catchUpToWal = coalesced(async () => {
    await retrying<"done">(() =>
      closed ? Promise.resolve("done") : wal.tail(mem.appliedThrough, installed.generation).then((tail) => follow(tail)),
    );
    return "done";
  });
  const listeners = new Set<ChangeListener>();
  /** Applied and not yet announced, in seq order. Drained outside IndexedDB callbacks. */
  let unannounced: ChangeEvent[] = [];
  let announcing = false;
  let bus: BroadcastChannel | undefined;
  /** Batches this tab's rows onto `bus`. */
  let rows: RowPost | undefined;
  /** Appends of this handle that have not joined the memtable yet. A read now would miss them. */
  let appending = 0;
  /** The landing of each row an append of this handle resolved with. */
  const landings = new WeakMap<WalRow, Promise<void>>();
  /** The `update` turns of this handle. Each waits for the one before it. */
  const updating = serial();
  /** A row of an `update` of this handle lost its seq, and no transaction of one has found the tail empty since. */
  let beaten = false;
  /** The host counts this handle among its watchers. An open that failed or closed before `watch` must not take another tab's place. */
  let watched = false;

  const pressure = new Backpressure(
    caps,
    () => mem.bytes,
    () => relieve(),
  );
  if (typeof BroadcastChannel !== "undefined") {
    bus = new BroadcastChannel(layersChannel(name));
    bus.addEventListener("message", (ev: MessageEvent<BusMessage>) => onMessage(ev.data));
    rows = rowPost(bus, rowPostMs);
  }
  const full = storageFullResponder(name, bus);

  function onMessage(data: BusMessage): void {
    if (closed) return;
    if (data.kind === "rows") {
      for (const row of data.rows) {
        // The catch-up reads the rest of the message's rows too.
        if (applyRecord({ seq: row.seq, ops: decodeOps(row.record, row.seq) }) === "gap") {
          void sync().catch(() => undefined);
          break;
        }
      }
      return announce();
    }
    if (data.kind === "full") return void full.answer(data.full).catch(() => undefined);
    // Every other kind catches up from the WAL: `generation`, `full-pull`, `full-done`, and any this build does not know.
    void sync().catch(() => undefined);
  }

  function ensureOpen(): void {
    if (closed) throwClosed();
  }

  /** The one place a record joins the memtable. */
  function applyRecord(record: WalRecord): "applied" | "already" | "gap" {
    const applied = mem.apply(record);
    if (applied === "applied") {
      unannounced.push({ kind: "append", seq: record.seq, ops: record.ops });
    }
    return applied;
  }

  /** The one place the memtable drops rows an installed generation covers. */
  function advance(through: Seq): void {
    if (mem.advanceTo(through)) {
      unannounced.push({ kind: "gap", through: mem.appliedThrough });
    }
  }

  /**
   * A listener that closes the handle calls this again. That call returns,
   * and the loop already running delivers `closed` once every listener has
   * the events before it.
   */
  function announce(): void {
    if (announcing) return;
    announcing = true;
    try {
      for (let events = unannounced; events.length > 0; events = unannounced) {
        unannounced = [];
        for (const event of events) {
          for (const listener of listeners) {
            try {
              listener(event);
            } catch (err) {
              console.error("changes() listener threw", err);
            }
          }
          if (event.kind === "closed") listeners.clear();
        }
      }
    } finally {
      announcing = false;
    }
  }

  /**
   * True when `generation` needs no load. Generations grow, so one below
   * the installed or loaded one is stale, unless the tail that names it is
   * `ahead` of the memtable (see `catchUp`).
   */
  function has(generation: Generation, ahead: boolean): boolean {
    return [installed, loaded].some(
      (layers) =>
        layers !== undefined &&
        (layers.generation === generation || (layers.generation > generation && !ahead)),
    );
  }

  /**
   * Make the generation of `tail` the loaded one, opening its runs when
   * needed, and pin the state the tail names, so the layers are pinned
   * from before they can be installed. `ahead` says the tail holds seqs past the
   * memtable, and `copy` is the manifest head that tail read. It names the
   * runs, so they open while the manifest file is read. The file is read
   * either way: it holds the block indexes, and a power loss can keep the
   * copy and lose the file with its runs. False when its manifest or one of
   * its runs is gone.
   *
   * Only the first load of an open gets `started`, and ends before the open
   * does. A retry reads the manifest again, which the host may have been
   * writing when the head start read it, and opens its files under the
   * reclaim lock.
   */
  async function load({ generation, ingestedThrough }: Pick<WalTail, "generation" | "ingestedThrough">, ahead: boolean, copy?: Uint8Array, started?: HeadStart): Promise<boolean> {
    if (has(generation, ahead)) return true;
    if (started) started.taken = true;
    // A head start of another generation is not taken: a manifest no flush recorded can list a run path that a
    // later flush of the same records writes again, and a file opened before that reads the replaced file.
    const early = started?.generation === generation ? started : undefined;
    const manifest = early?.manifest ?? loadGeneration(fs, generation);
    const files = runsOfCopy(copy, generation) ?? (await manifest)?.runs;
    if (!files) return false;
    const unpin = holdPin(name, `${generation}.${ingestedThrough}`);
    const runs: (Run | undefined)[] = [];
    const settled = await Promise.allSettled([
      manifest,
      // An open reads its tail under the open lock, and no host removes a run that tail names until the lock goes (`unlessHeld`).
      ...files.map(async ({ path, bytes }, i) => (runs[i] = await openRun(path, started && bytes, i, manifest, early?.files))),
    ]);
    const held = runs.filter((r) => r !== undefined);
    const gone = held.length < files.length;
    const failed = settled.find((r) => r.status === "rejected");
    const meta = failed ? undefined : await manifest;
    if (failed || gone || !meta || closed || has(generation, ahead)) {
      dropRuns(held);
      unpin();
      if (failed) throw failed.reason;
      return !gone && !!meta;
    }
    if (loaded) release(loaded);
    loaded = {
      generation,
      pin: { through: ingestedThrough, unpin },
      runs: held,
      levels: runLevels(meta.runs.map((r) => r.level), held.map((r) => r.reader)),
      marks: meta.marks,
      refs: 1,
    };
    return true;
  }

  /**
   * The open run at `path`, run `i` of `manifest`, counted for one more
   * `Layers`. Undefined when the file or the manifest is gone, which the
   * generation retries handle. `bytes` is given for a run known to be there.
   * Reads no run bytes: the reader loads its blocks and its Bloom filter on
   * first use.
   */
  async function openRun(path: string, bytes: number | undefined, i: number, manifest: Promise<GenerationMeta | undefined>, early?: HeadStart["files"]): Promise<Run | undefined> {
    let run = openRuns.get(path);
    if (!run) {
      const opened = early?.get(path);
      early?.delete(path);
      const file = await (opened ?? fs.open(path, bytes));
      if (!file) return undefined;
      // A manifest that does not decode fails the load, which awaits it too.
      const meta = (await manifest.catch(() => undefined))?.runs[i];
      run = openRuns.get(path);
      if (run || !meta) file.close();
      else openRuns.set(path, (run = { path, file, reader: new SstReader(file, cache, meta, largeOf), layers: 0 }));
      if (!run) return undefined;
    }
    run.layers += 1;
    return run;
  }

  function retain(layers: Layers): void {
    layers.refs += 1;
  }

  function release(layers: Layers): void {
    if (--layers.refs > 0) return;
    dropRuns(layers.runs);
    layers.pin?.unpin();
  }

  /**
   * Pin the state the handle reads now, when the installed layers were
   * pinned under another `ingestedThrough`: the first tail of an open, or a
   * repair that recorded the same generation past other seqs.
   * The layers are replaced by a copy over the same runs, pinned before the
   * old ones, which a view may still hold with their pin, are let go.
   */
  function repin(): void {
    const old = installed;
    const through = mem.ingestedThrough;
    for (const run of old.runs) run.layers += 1;
    installed = { ...old, pin: { through, unpin: holdPin(name, `${old.generation}.${through}`) }, refs: 1 };
    release(old);
  }

  function dropRuns(runs: readonly Run[]): void {
    for (const run of runs) {
      if (--run.layers > 0) continue;
      openRuns.delete(run.path);
      run.reader.close();
      run.file.close();
    }
  }

  /** True when `tail` was read before the installed generation was recorded. */
  function old(tail: WalTail): boolean {
    return tail.ingestedThrough < mem.ingestedThrough;
  }

  /**
   * Apply `tail` to the memtable. Synchronous, so it can run inside an
   * IndexedDB transaction. Returns the tail when it needs a generation this
   * tab does not have yet.
   */
  function catchUp(tail: WalTail): WalTail | undefined {
    const behind = tail.ingestedThrough > mem.appliedThrough;
    const layers = loaded?.generation === tail.generation ? loaded : undefined;
    // A tail read before the installed generation was recorded names a
    // stale generation and ingestedThrough. It is never ahead of the
    // memtable, which caught up to the installed one, and when it is `old`
    // its generation can be the higher one: a repair recorded a lower
    // generation past its seqs. A tail that is ahead and names a lower
    // generation comes after a repair (design.md, "Recovery"), so this tab
    // follows it.
    if (
      (tail.generation > installed.generation && !old(tail)) ||
      (behind && tail.generation < installed.generation)
    ) {
      if (layers) {
        release(installed);
        installed = layers;
        loaded = undefined;
      } else if (behind) {
        return tail;
      }
    }
    if (loaded && (loaded.generation <= installed.generation || loaded === layers)) {
      release(loaded);
      loaded = undefined;
    }
    if (installed.generation === tail.generation) {
      advance(tail.ingestedThrough);
      if (installed.pin?.through !== mem.ingestedThrough) repin();
    }
    for (const record of tail.records) {
      if (applyRecord(record) === "gap") {
        throw new CommitError(`wal gap before seq ${record.seq}`);
      }
    }
    return undefined;
  }

  /**
   * Catch up to everything acked before the call, and install the current
   * generation. Reads after it resolves see other tabs' acked writes.
   */
  async function sync(): Promise<void> {
    ensureOpen();
    return catchUpToWal();
  }

  /**
   * Run `attempt` once without the reclaim lock, the usual path. A run or
   * manifest that went missing mid-load was almost always reclaimed after
   * a newer generation replaced it, and under churn that can repeat on
   * every try. So the retries hold the reclaim lock shared: the host
   * removes no file until they return, and the generation a retry reads
   * keeps every file (design.md, "Loading a generation under churn").
   * Nothing the host does removes a file while the lock is held, so a
   * retry that finds one "gone" repairs, and gives up after
   * `GENERATION_RETRIES`.
   */
  async function retrying<T>(attempt: () => Promise<T | Retry>): Promise<T> {
    const first = await attempt();
    if (finished(first)) return first;
    return holdingFiles(name, async () => {
      for (let gone = 0; ; ) {
        const step = await attempt();
        if (finished(step)) return step;
        if (step === "gone") {
          if (++gone >= GENERATION_RETRIES) corrupt(GENERATION_GONE);
          // After a power loss the files can be gone for good: the host's `reconcile` records a
          // generation that pairs with the WAL (design.md, "Recovery"), and changes nothing while
          // IndexedDB names another generation than the one found broken.
          await ingestClient.repair(name);
        }
      }
    });
  }

  /**
   * The open's catch-up. The tail is read and its generation loaded while
   * recovery checks, and the tail applies when recovery wrote nothing.
   * Otherwise the tail is not one any more, and a sync reads again.
   */
  async function boot(recovering: Promise<boolean>, head: HeadStart): Promise<void> {
    // The runs open while the records are read. The read settles once the
    // load has, so no load installs its generation after the fallback below.
    let loading: Promise<boolean> | undefined;
    const reading = wal
      .tail(SEQ_ZERO, GENERATION_NONE, (generation, ingestedThrough, manifest) => {
        loading = Promise.resolve(manifest).then((copy) => load({ generation, ingestedThrough }, ingestedThrough > SEQ_ZERO, copy, head));
        loading.catch(() => undefined);
      })
      .finally(() => loading);
    const [kept, tail] = await Promise.all([recovering, reading.catch(() => undefined)]);
    if (tail && kept && (await follow(tail)) === "done") return;
    if (loaded) release(loaded);
    loaded = undefined;
    await sync();
  }

  /**
   * Catch up to `tail`. "behind" when another load installed a newer
   * generation meanwhile, "gone" when the tail's generation lacks a file.
   */
  async function follow(tail: WalTail): Promise<"done" | Retry> {
    if (closed) return "done";
    let whole = true;
    if (tail.generation !== installed.generation && !old(tail)) {
      const ahead = tail.ingestedThrough > mem.appliedThrough;
      whole = await load(tail, ahead, tail.manifest);
      if (closed) return "done";
    }
    let missing: WalTail | undefined;
    try {
      missing = catchUp(tail);
    } finally {
      announce();
    }
    if (missing === undefined) return "done";
    return whole ? "behind" : "gone";
  }

  /** The appends of this handle that one row holds land it once, and each waits for that landing. */
  function landed(row: WalRow): Promise<void> {
    let landing = landings.get(row);
    if (!landing) landings.set(row, (landing = land(row)));
    return landing;
  }

  /**
   * Join this tab's committed row to the memtable and announce it before
   * the ack resolves. A gap means another tab appended first: catch up,
   * which reads the row too. A row with no ops lost its seq, and the
   * transaction `write` runs next reads the tail, so it waits for no catch-up.
   */
  async function land({ seq, ops, record }: WalRow): Promise<void> {
    if (applyRecord({ seq, ops: resolveOps(ops, seq) }) === "gap" && ops.length && !closed) await sync();
    pressure.landed();
    announce();
    // Tell the other tabs and the host about the row.
    rows?.add({ seq, record });
  }

  /** One flush for the backpressure gate. True when it moved this tab to a newer generation. */
  async function relieve(): Promise<boolean> {
    const before = installed.generation;
    await flush(false);
    return installed.generation > before;
  }

  /**
   * In one readwrite transaction, catch the memtable up, let `plan` choose a
   * batch against it, and append. The batch joins the memtable at its seq,
   * so this tab reads its own write as soon as the ack resolves. Awaiting
   * inside the transaction would commit it, so `warm` loads what `plan`
   * reads before each attempt, and a `plan` that still misses appends
   * nothing and is retried. A tail that names a generation this tab lacks
   * appends nothing either: the tab loads it and tries again (`retrying`).
   * It first waits out a full memtable (`Backpressure.admit`). Resolves with the
   * appended row, none when `plan` chose no ops, and `plan`'s result.
   */
  async function write<R>(
    plan: () => Maybe<Batch & { readonly result: R }>,
    warm: () => Promise<unknown>,
  ): Promise<Appended<R>> {
    // Only its turn: the handle is checked open again below.
    await pressure.admit();
    const out = await retrying(async () => {
      for (;;) {
        await warm();
        ensureOpen();
        let missing: WalTail | undefined;
        let miss: Miss | undefined;
        const appended = await wal
          .appendAfter(mem.appliedThrough, (tail) => {
            missing = catchUp(tail);
            if (missing !== undefined) return undefined;
            const planned = plan();
            if (!(planned instanceof Miss)) return planned;
            miss = planned;
            return undefined;
          })
          .finally(() => announce());
        if (appended) return appended;
        if (missing !== undefined) return (await load(missing, true)) ? "behind" : "gone";
        // The next warm reads again and surfaces a real failure.
        await miss?.ready.catch(() => undefined);
      }
    });
    if (out.row) await landed(out.row);
    return out;
  }

  /**
   * Runs `attempt` over the installed levels until it stops missing. While
   * it waits it holds those levels, so a generation installed meanwhile
   * cannot let the host delete the files it is reading.
   */
  async function settleInstalled<T>(
    attempt: (levels: readonly RunLevel[]) => Maybe<T>,
    held?: ReadSet,
  ): Promise<T> {
    const layers = installed;
    const read = () => attempt(layers.levels);
    let first: Maybe<T>;
    try {
      first = held ? held.attempt(read) : read();
    } catch (err) {
      return readFailed(err);
    }
    if (!(first instanceof Miss)) return first;
    return holding(layers, () => (held ?? new ReadSet()).settle(read, first));
  }

  /**
   * How every failed read rejects, of the handle, a view or a `range`. On a
   * handle closed meanwhile it throws ClosedError. One that met corruption
   * has the host look first: a manifest that can stand in is recorded, for
   * the next open. It says CorruptDatabaseError only once the host answered.
   * A host that could not look proves nothing about the data: the read
   * rejects with that failure, and the next failed read asks again.
   */
  async function readFailed(err: unknown): Promise<never> {
    ensureOpen();
    if (err instanceof CorruptDatabaseError) await (repaired ??= hostLook());
    throw err;
  }

  /** Has the host look at the files. Resolves once it answered, and rejects when it could not look. */
  async function hostLook(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const silent = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new StorageUnavailableError("the host did not answer")), REPAIR_WAIT_MS);
    });
    try {
      await Promise.race([ingestClient.repair(name), silent]);
    } catch (failure) {
      // The host's refusal. The read's own error names the file.
      if (failure instanceof CorruptDatabaseError) return;
      repaired = undefined;
      // A browser error in the host crosses the port as a plain Error.
      throw failure instanceof OpfsLsmError ? failure : unavailable("the repair", failure);
    } finally {
      clearTimeout(timer);
    }
  }

  /** Runs `read` holding `layers`. */
  async function holding<T>(layers: Layers, read: () => Promise<T>): Promise<T> {
    retain(layers);
    try {
      return await read();
    } catch (err) {
      return await readFailed(err);
    } finally {
      release(layers);
    }
  }

  /**
   * What an operation judges rows against: the installed marks joined with
   * the memtable's. Take it in the turn that captures the installed levels,
   * and keep it for the whole operation.
   */
  function marks(): Marks {
    const base = installed.marks;
    const live = mem.marks;
    return live.length > 0 ? [...base, ...live] : base;
  }

  function memRows(keys: readonly Uint8Array[]): (MemRow | undefined)[] {
    return keys.map((k) => mem.get(k));
  }

  async function batch(build: (tx: BatchTx) => void): Promise<number> {
    ensureOpen();
    const collected = collectBatch(build);
    if (collected.ops.length === 0) return mem.appliedThrough;
    // After a close that came while it waited its turn, the append rejects with ClosedError.
    return pressure.admit(() => commit(collected));
  }

  /**
   * Append a batch by group commit and land its row, which batches appended
   * with it may share. With `validAt`, the row has its ops at that seq alone
   * (`rowValid`): at any other it lands with none, here as in every other
   * reader.
   */
  async function commit({ ops, large }: Batch, validAt?: Seq): Promise<Seq> {
    appending++;
    try {
      const row = await wal.append(ops, large, validAt);
      await landed(row);
      return row.seq;
    } finally {
      appending--;
    }
  }

  /**
   * One `update`, with no other of this handle running. It reads the
   * memtable, runs `body`, and appends a row that is valid only at
   * `appliedThrough + 1`, by group commit: one round trip. The row takes
   * that seq exactly when no other write committed since the read, so then
   * `body` saw the state just before its own write. Otherwise the row has no
   * ops, and `write` runs `body` again inside a transaction, which cannot
   * lose. `write` runs it alone when an append of this handle is in flight,
   * whose row the memtable lacks, and again when `body` wrote nothing or
   * threw, so that what it returns or throws was read at the committed
   * head. It also runs it alone after a row lost (`beaten`): while another
   * tab keeps writing, every row would lose, and cost a round trip more
   * than the transaction alone.
   *
   * `tx.read` reads in the turn `body` runs in, so it reads the state
   * `body` got its values from. A read that waits for a page ends that run
   * of `body`, here and in the transaction: nothing is appended, the page
   * loads, and `body` runs again from a new read of every key.
   */
  async function updateOnce<T>(
    ks: readonly CheckedKey[],
    body: (values: readonly (Uint8Array | undefined)[], tx: UpdateTx) => T,
  ): Promise<T> {
    // One set for the warm reads and the reads that cannot wait for a load.
    const held = new ReadSet();
    const read = (keys: readonly CheckedKey[]) => keysReader(memRows(keys), keys, marks());
    /** A read that cannot wait: of the memtable and the pages in memory, in this turn. */
    const now = (keys: readonly CheckedKey[]) => held.attempt(() => read(keys)(installed.levels));
    /** What `warm` loads: `ks`, then the keys the last run of `body` gave `tx.read`. */
    let wanted = ks;
    /** What the last `warm` read of `ks`, and the `appliedThrough` it read at. */
    let warmed: [Seq, (Uint8Array | undefined)[]] | undefined;
    const plan = () => {
      // Nothing landed since the warm read, so it read this state: no second read.
      const values = warmed?.[0] === mem.appliedThrough ? warmed[1] : now(ks);
      warmed = undefined;
      if (values instanceof Miss) return held.keep(values);
      wanted = ks;
      let result!: T;
      /** The load a `tx.read` waits for. This run of `body` does not count, whatever it did after. */
      let miss: Miss | undefined;
      let collected: Batch | undefined;
      try {
        collected = collectBatch(
          (tx) => (result = body(values, tx)),
          (keys) => {
            if (!miss) {
              const more = keys.map(checkKey);
              wanted = wanted.concat(more);
              const got = now(more);
              if (!(got instanceof Miss)) return got;
              miss = got;
            }
            throw miss;
          },
        );
      } catch (err) {
        if (!miss) throw err;
      }
      return miss ? held.keep(miss) : { ops: collected!.ops, large: collected!.large, result };
    };
    const warm = async () => {
      // The rows, levels and marks it reads are all taken now, so the values are the state at `at`.
      const at = mem.appliedThrough;
      const values = await settleInstalled(read(wanted), held);
      // Only the values of `ks` are kept: `tx.read` reads its keys in the turn `body` runs in.
      values.length = ks.length;
      warmed = [at, values];
    };
    // Only its turn: the handle is checked open again below.
    await pressure.admit();
    let next: Seq;
    for (;;) {
      await warm();
      ensureOpen();
      // No await from here to the append: the seq the row is valid at and the state `body` reads are one instant.
      next = nextSeq(mem.appliedThrough);
      if (appending || beaten) break;
      let planned: ReturnType<typeof plan> | undefined;
      try {
        planned = plan();
      } catch {
        // This handle can lag another tab's write: the run in `write`, at the head, throws for good.
      }
      if (planned instanceof Miss) {
        // The next `warm` loads what missed again and surfaces a failure, so the one of this load is dropped.
        await planned.ready.catch(() => undefined);
        continue;
      }
      if (planned?.ops.length) {
        if (rowValid(next, await commit(planned, next))) return planned.result;
        beaten = true;
      }
      break;
    }
    const out = await write(plan, warm);
    // The transaction took the seq this update started at: no other write is in the way.
    if (out.row?.seq === next) beaten = false;
    return out.result;
  }

  function watch(): void {
    // A handle the browser closed while it loaded has already run its close.
    if (closed) return;
    ingestClient.watch(name);
    watched = true;
  }

  /** Have the host flush the WAL, and load what it published. */
  async function flush(waitForCompaction: boolean): Promise<{ generation: number }> {
    ensureOpen();
    const result = await ingestClient.ingest(name, waitForCompaction);
    await sync();
    return result;
  }

  /**
   * Close the handle, with `reason` in its `closed` event. "destroyed": the
   * WAL connection was asked to close, by `destroyDb`'s fence or by the
   * browser deleting the database. A read that fails afterwards rejects
   * with `ClosedError`: the files may be gone. A later call returns the
   * first one's promise. Not on `Db`: only the open's WAL hook passes "destroyed".
   */
  function closeWith(reason: CloseReason): Promise<void> {
    if (closed) return closed;
    closed = (async () => {
      // Before the connection closes: `destroyDb` removes the folder once every connection has.
      await fs.quiesce?.();
      wal.close();
      release(installed);
      if (loaded) release(loaded);
      loaded = undefined;
    })();
    unannounced.push({ kind: "closed", reason });
    announce();
    full.close();
    rows?.close();
    bus?.close();
    if (watched) ingestClient.unwatch(name);
    ingestClient.close();
    return closed;
  }

  const db: Db = {
    name,
    async get(key) {
      ensureOpen();
      const k = checkKey(key);
      const row = mem.get(k);
      const m = marks();
      return settleInstalled((levels) => pointGet(row, levels, k, m));
    },
    async getMany<T>(keys: readonly Uint8Array[], decode?: Decode<T>): Promise<(T | undefined)[]> {
      ensureOpen();
      const ks = keys.map(checkKey);
      // With the levels `settleInstalled` holds, these rows are one state of the store, whatever lands while a page loads.
      const mems = memRows(ks);
      const m = marks();
      return settleInstalled(keysReader(mems, ks, m, decode));
    },
    put: (key, value) => batch((tx) => tx.put(key, value)),
    delete: (key) => batch((tx) => tx.delete(key)),
    batch,
    async update(keys, body) {
      ensureOpen();
      const ks = keys.map(checkKey);
      return updating(() => updateOnce(ks, body));
    },
    async count(range) {
      ensureOpen();
      const layers = installed;
      const step = scanStep(mem, layers.levels, marks(), range);
      return holding(layers, () => countOf(step));
    },
    range: (range) =>
      rangeScan(
        () => {
          ensureOpen();
          const layers = installed;
          const step = withValues(scanStep(mem, layers.levels, marks(), range));
          retain(layers);
          return [step, () => release(layers)];
        },
        ensureOpen,
        readFailed,
      ),
    async view(body) {
      ensureOpen();
      const layers = installed;
      retain(layers);
      const snap = viewSnapshot(
        mem.appliedThrough,
        mem.pin(),
        layers.levels,
        marks(),
        () => {
          retain(layers);
          return () => release(layers);
        },
        readFailed,
      );
      try {
        return await body(snap);
      } finally {
        snap.close();
        release(layers);
      }
    },
    changes(listener) {
      ensureOpen();
      // A function of its own per call, so two subscriptions of one function end apart.
      const own: ChangeListener = (event) => listener(event);
      listeners.add(own);
      return () => {
        listeners.delete(own);
      };
    },
    onStorageFull(handler) {
      ensureOpen();
      return full.on(handler);
    },
    sync,
    close: () => closeWith("close"),
  };

  internals.set(db, [name, wal, fs, ingestClient, cache, mem, flush]);
  return [db, boot, watch, closeWith];
}
