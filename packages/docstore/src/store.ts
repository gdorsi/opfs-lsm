import { openDb, prefixBound, type BatchTx, type ChangeEvent, type Db, type Entry, type OpenOptions, type UpdateTx, type ViewSnapshot } from "@opfs-lsm/kv";
import { LIMITS, ROW_OVERHEAD } from "@opfs-lsm/kv/internal";
import { tupleBounds } from "@opfs-lsm/kv/tuple";
import {
  bind,
  clearCollection,
  encodeCatalog,
  initialCatalog,
  normalizeSchema,
  parseCatalog,
  reconcile,
  sameCatalog,
  settleIndex,
  type BoundCatalog,
  type BoundCollection,
  type DeclaredSchema,
  type Edit,
  type BoundIndex,
  type IndexRef,
  type IndexState,
  type StoredCatalog,
} from "./catalog.js";
import { createCollection, deletePlanner, modifyPlanner, putPlanner, type Collection } from "./collection.js";
import { decodeDoc, deletable, docEncoder, entriesOf, indexEntries, uniqueConflict, type Claim } from "./derive.js";
import { badDoc, badSchema } from "./errors.js";
import { CATALOG_KEY, EMPTY, after, bytesEqual, idOf, touches } from "./keys.js";
import type { CollectionName, DocOf, IndexesOf, InputOf, Schema } from "./schema.js";

export interface DocStore<S extends Schema> {
  /** The kv database the store keeps its documents in, to share with other packages. Keys starting with 0x64 belong to this package. */
  readonly db: Db;
  /** A typed handle. Operations on a collection the stored catalog lacks throw "schema". */
  collection<C extends CollectionName<S>>(name: C): Collection<DocOf<S, C>, IndexesOf<S, C>, InputOf<S, C>>;
  /**
   * The writes `body` names, to several collections, in one kv transaction:
   * all land or none do. `body` runs synchronously. A collection takes one
   * write per batch, and a second, or a body that returns a Promise, throws
   * DocStoreError "document". Errors are those of each write.
   */
  batch(body: (batch: WriteBatch<S>) => void): Promise<void>;
  /** Closes `db` when `openDocStore` opened it from a `name`. A `db` the app passed stays open: the app closes it. */
  close(): Promise<void>;
}

/** Where the store's kv comes from: `name` and kv's other open options, or a `db` the app opened. */
type KvSource =
  | (OpenOptions & { readonly db?: undefined })
  | ({ readonly db: Db } & { readonly [K in keyof OpenOptions]?: undefined });

/** What `openDocStore` takes: a schema, and a `name` to open kv by or a `db`. */
export type DocStoreOptions = Schema & KvSource;

/**
 * Open kv by `name`, or take the app's `db`, bring the stored catalog in
 * line with the schema, and return the store. Open waits for the indexes
 * the schema declares, so each is ready or failed once it resolves. When it
 * opened kv and then fails, it closes kv before it rejects.
 */
export async function openDocStore<S extends DocStoreOptions>(options: S): Promise<DocStore<S>> {
  const { db, version: _version, collections: _collections, drop: _drop, ...open } = options;
  if (!db === !open.name) badSchema("need name or db");
  const declared = normalizeSchema(options);
  const kv = db ?? (await openDb(open as OpenOptions));
  try {
    // A plain read first: the readwrite transaction runs only when the catalog has to change.
    const read = await kv.get(CATALOG_KEY);
    let known: readonly [Uint8Array, StoredCatalog] | undefined;
    try {
      const readCatalog = read && parseCatalog(read);
      if (readCatalog && !reconcile(readCatalog, declared)) known = [read!, readCatalog];
    } catch {
      // The read can lag another tab's catalog write: the transaction, at the head, throws for good.
    }
    const [bytes, catalog] =
      known ??
      (await kv.update([CATALOG_KEY], ([stored], tx): readonly [Uint8Array, StoredCatalog] => {
        const current = stored && parseCatalog(stored);
        const next = reconcile(current, declared);
        return next ? [storeEdit(tx, next), next.catalog] : [stored!, current!];
      }));
    const store = new DocStoreImpl<S>(kv, !db, declared, bind(bytes, catalog, declared));
    await DocStoreImpl.start(store);
    return store;
  } catch (err) {
    if (!db) await kv.close();
    throw err;
  }
}

/** Names the writes of a `batch`, each as its collection's method of the same name does it. */
export interface WriteBatch<S extends Schema> {
  collection<C extends CollectionName<S>>(name: C): BatchWrites<InputOf<S, C>, DocOf<S, C>>;
}

export interface BatchWrites<In, T> {
  putMany(docs: readonly In[]): void;
  modifyMany(ids: readonly string[], fn: (docs: readonly (T | undefined)[]) => readonly (In | null | undefined)[]): void;
  deleteMany(ids: readonly string[]): void;
}

export type WritePlan<R> = readonly [
  /** Point keys the body reads, after CATALOG_KEY, which the store puts first. */
  keys: readonly Uint8Array[],
  /** Runs inside kv's `update` with the values of `keys`, and reads any other key with `tx.read`. */
  apply: (values: readonly (Uint8Array | undefined)[], tx: UpdateTx) => R,
];

/** What the body of an `update` returns to plan again, after the stored catalog or a row it read changed. The body writes nothing else into `tx`, except a catalog it recreates. */
const RETRY: unique symbol = Symbol("retry");

type FeedWait = (name: string, seq: number) => Promise<unknown> | undefined;

export type StoreCore = readonly [
  db: Db,
  /** The seq of the last record kv announced. A write that resolved is at or below it. */
  head: () => number,
  /** Per change feed: the read to wait for while its feed of collection `name` has not shown the record at `seq`. */
  feeds: Set<FeedWait>,
  /** The collection in the catalog that `snap` holds. A promise only when the catalog has to be read. */
  collectionAt: (snap: ViewSnapshot, name: string) => BoundCollection | Promise<BoundCollection>,
  /** The collection in this handle's latest catalog, or undefined when it has none. */
  collectionNow: (name: string) => BoundCollection | undefined,
  /** The collection in catalog `bytes`, which a record or a snapshot holds. */
  collectionIn: (bytes: Uint8Array | undefined, name: string) => BoundCollection,
  /** One kv `update`, planned against this handle's catalog and planned again whenever the stored catalog differs. */
  write: <R>(name: string, planner: Planner<R>) => Promise<R>,
  clear: (name: string) => Promise<void>,
];

export type Planner<R> = (coll: BoundCollection) => WritePlan<R>;

const BACKFILL_ROWS = 500;
const BACKFILL_OPS = 8_000;
const BACKFILL_BYTES = 4 << 20;

function collectionOf(bound: BoundCatalog, name: string): BoundCollection {
  const coll = bound.collections.get(name);
  if (!coll) badSchema(`no collection "${name}"`);
  return coll;
}

/** Write `edit` into `tx`: the catalog, then a range delete for each prefix it drops. Returns the catalog's bytes. */
function storeEdit(tx: BatchTx, edit: Edit): Uint8Array {
  const bytes = encodeCatalog(edit.catalog);
  tx.put(CATALOG_KEY, bytes);
  // Not `tupleBounds`: index id 255 is `64 CC CC FF`, which `tupleBounds(64 CC CC)` would exclude.
  for (const prefix of edit.drop) tx.deleteRange(prefixBound(prefix));
  return bytes;
}

/** The collection and an index while it is building, named as `settleIndex` names it. */
function building(bound: BoundCatalog, { lineage, collection, index }: IndexRef): readonly [BoundCollection, BoundIndex] | undefined {
  if (bound.catalog.lineage !== lineage) return undefined;
  for (const coll of bound.collections.values()) {
    if (coll.id !== collection) continue;
    const ix = coll.maintained.find((p) => p.id === index);
    return ix?.building ? [coll, ix] : undefined;
  }
  return undefined;
}

/** Resolves when the background backfills of `store` have finished. */
export async function whenIdle<S extends Schema>(store: DocStore<S>): Promise<void> {
  const jobs = DocStoreImpl.jobs(store as DocStoreImpl<S>);
  while (jobs.size > 0) await Promise.all(jobs);
}

class DocStoreImpl<S extends Schema> implements DocStore<S> {
  /** The backfills this handle runs, which `whenIdle` waits for. */
  readonly #jobs = new Set<Promise<void>>();
  readonly #feeds = new Set<FeedWait>();
  #head = 0;
  /**
   * The kv seq whose state has `#bound` as its catalog, or NaN when none is
   * known, as at open, whose catalog read has no seq. A handle reads one
   * state at each seq, so a snapshot at this seq needs no catalog read. kv
   * can read a record before it announces it, so a snapshot past this seq
   * reads its own catalog.
   */
  #syncedAt = NaN;
  /** Counts the calls of `#move`, so a read can tell that none ran while it waited. */
  #moves = 0;
  readonly #ownsDb: boolean;
  readonly #declared: DeclaredSchema;
  #bound: BoundCatalog;
  readonly #core: StoreCore;

  static jobs(store: DocStoreImpl<Schema>): Set<Promise<void>> {
    return store.#jobs;
  }

  static start(store: DocStoreImpl<Schema>): Promise<unknown> {
    return store.#startBackfills();
  }

  constructor(
    readonly db: Db,
    /** `openDocStore` opened `db`, so `close` closes it. */
    ownsDb: boolean,
    declared: DeclaredSchema,
    bound: BoundCatalog,
  ) {
    this.#ownsDb = ownsDb;
    this.#declared = declared;
    this.#bound = bound;
    this.#core = [
      db,
      () => this.#head,
      this.#feeds,
      (snap, name) => (snap.seq === this.#syncedAt ? collectionOf(this.#bound, name) : this.#readCatalog(snap, name)),
      (name) => this.#bound.collections.get(name),
      (bytes, name) => collectionOf(this.#boundIn(bytes), name),
      async <R>(name: string, planner: Planner<R>) => (await this.#writeAll([[name, planner]]))[0] as R,
      (name) => this.#editCatalog((c) => clearCollection(c, name)).then(() => this.#shown(name)),
    ];
    // The listener lets the store go once nothing else holds it, and kv drops the listener when it closes.
    const store = new WeakRef(this);
    const off = db.changes((event) => {
      const live = store.deref();
      if (live) live.#follow(event);
      else off();
    });
  }

  /** The one place `#bound` and `#syncedAt` change, so they always change together. */
  #move(bound: BoundCatalog, syncedAt: number): void {
    this.#bound = bound;
    this.#syncedAt = syncedAt;
    this.#moves++;
  }

  /** Move along the records kv announces. */
  #follow(event: ChangeEvent): void {
    // The catalog may have changed in records that kv never announced.
    if (event.kind === "gap") this.#move(this.#bound, NaN);
    if (event.kind !== "append") return;
    this.#head = event.seq;
    // A read ahead of the feed bound a state that already holds a record at or below `#syncedAt`.
    if (event.seq <= this.#syncedAt) return;
    // A record with no catalog op has the catalog of the seq before it.
    let next = event.seq === this.#syncedAt + 1 ? this.#bound : undefined;
    for (const op of event.ops) {
      if (op.type === "deleteRange") {
        if (touches(op, CATALOG_KEY)) next = undefined;
        continue;
      }
      if (!bytesEqual(op.key, CATALOG_KEY)) continue;
      // The event carries no byte of a value over 1 MiB: the next read finds the catalog in its snapshot.
      if (op.type === "putLarge") {
        next = undefined;
        continue;
      }
      try {
        next = this.#boundIn(op.type === "put" ? op.value : undefined);
      } catch {
        // A catalog this library cannot read: the read that meets it throws.
        next = undefined;
      }
    }
    this.#move(next ?? this.#bound, next ? event.seq : NaN);
  }

  collection<C extends CollectionName<S>>(name: C): Collection<DocOf<S, C>, IndexesOf<S, C>, InputOf<S, C>> {
    const encode = docEncoder(name, this.#declared.validators.get(name));
    return createCollection(this.#core, name, this.#declared.collections.get(name) ?? new Map(), encode);
  }

  async batch(body: (batch: WriteBatch<S>) => void): Promise<void> {
    const writes = new Map<string, Planner<unknown>>();
    let open = true;
    const add = (name: string, planner: Planner<unknown>) => {
      if (!open) badDoc("a batch takes writes only while its body runs");
      if (writes.has(name)) badDoc(`duplicate batch "${name}"`);
      writes.set(name, planner);
    };
    let ret: unknown;
    try {
      ret = body({
        collection: (name) => {
          const encode = docEncoder(name, this.#declared.validators.get(name));
          return {
            putMany: (docs) => add(name, putPlanner(encode, docs)),
            modifyMany: (ids, fn) => add(name, modifyPlanner(encode, ids, fn)),
            deleteMany: (ids) => add(name, deletePlanner(ids)),
          };
        },
      });
    } finally {
      open = false;
    }
    if (typeof (ret as PromiseLike<unknown> | undefined)?.then === "function") {
      // The batch fails here, so a rejection of the body's promise would reach nobody.
      Promise.resolve(ret).catch(() => {});
      badDoc("async batch body");
    }
    if (writes.size === 0) await this.db.batch(() => {});
    else await this.#writeAll([...writes]);
  }

  async close(): Promise<void> {
    if (this.#ownsDb) await this.db.close();
  }

  async #readCatalog(snap: ViewSnapshot, name: string): Promise<BoundCollection> {
    const moves = this.#moves;
    // Read where it is stored: the catalog is nearly always the one already bound.
    const [read] = await snap.getMany([CATALOG_KEY], (bytes) => this.#boundIn(bytes));
    const bound = read ?? this.#boundIn(undefined);
    // The store stood still since the snapshot was taken, so it holds no catalog newer than this one.
    if (moves === this.#moves) this.#move(bound, snap.seq);
    return collectionOf(bound, name);
  }

  async #writeAll(writes: readonly (readonly [name: string, planner: Planner<unknown>])[]): Promise<unknown[]> {
    for (let synced = false; ; ) {
      const bound = this.#bound;
      let plans: WritePlan<unknown>[];
      try {
        plans = writes.map(([name, planner]) => planner(collectionOf(bound, name)));
      } catch (err) {
        // The planner reads this handle's state, which can lag another tab's write: its error holds once it has read every write acked before the call.
        if (synced) throw err;
        await this.db.sync();
        // A catalog write that a flush folded reaches the feed as a gap, which does not say what it wrote.
        this.#adopt(await this.db.get(CATALOG_KEY));
        synced = true;
        continue;
      }
      const out = await this.db.update([CATALOG_KEY, ...plans.flatMap((p) => p[0])], ([catalog, ...values], tx) => {
        if (!catalog) {
          storeEdit(tx, initialCatalog(this.#declared));
          return RETRY;
        }
        if (!sameCatalog(catalog, bound.bytes)) {
          this.#adopt(catalog);
          return RETRY;
        }
        let at = 0;
        return plans.map((p) => p[1](values.slice(at, (at += p[0].length)), tx));
      });
      if (out === RETRY) continue;
      for (const [name] of writes) await this.#shown(name);
      return out;
    }
  }

  /**
   * Resolves once every change feed of `name` has shown the records kv
   * announced so far, a resolved write's among them. A feed that reads
   * meanwhile holds the events behind the read, so this waits for the reads
   * that hold those records, and for no later one.
   */
  async #shown(name: string): Promise<void> {
    const head = this.#head;
    for (const feed of this.#feeds) for (let read, last; (read = feed(name, head)) !== last; ) await (last = read);
  }

  /**
   * Apply a transition in one `update([CATALOG_KEY])`. Transitions return
   * undefined once applied, so a repeat writes nothing. `#bound` holds the
   * result once this resolves: kv announces a write before it resolves it
   * (the contract on kv's `ChangeEvent`), and `#follow` binds it.
   */
  async #editCatalog(edit: (c: StoredCatalog) => Edit | undefined): Promise<void> {
    await this.db.update([CATALOG_KEY], ([stored], tx) => {
      const next = edit(this.#adopt(stored).catalog);
      if (next) storeEdit(tx, next);
    });
  }

  /**
   * The catalog `bytes` bound, or `#bound` itself when it is the same catalog. Leaves `#bound` alone. A new catalog
   * binds a copy: `bytes` can be a view of a memtable chunk or a read buffer, which `#bound` would keep alive.
   */
  #boundIn(bytes: Uint8Array | undefined): BoundCatalog {
    if (!bytes) return bind(EMPTY, initialCatalog(this.#declared).catalog, this.#declared);
    return sameCatalog(bytes, this.#bound.bytes) ? this.#bound : bind(bytes.slice(), parseCatalog(bytes), this.#declared);
  }

  /** Bind `bytes`, which a write read at the head of the log. kv does not say at which seq. */
  #adopt(bytes: Uint8Array | undefined): BoundCatalog {
    const bound = this.#boundIn(bytes);
    if (bound !== this.#bound) this.#move(bound, NaN);
    return bound;
  }

  /** Start a backfill for every building index. Resolves once the declared ones are ready. */
  #startBackfills(): Promise<unknown> {
    const waited: Promise<void>[] = [];
    const { lineage } = this.#bound.catalog;
    for (const coll of this.#bound.collections.values()) {
      for (const ix of coll.maintained) {
        if (!ix.building) continue;
        const ref: IndexRef = { lineage, collection: coll.id, index: ix.id };
        // Start on the next task: kv's first scan copies every memtable row in its
        // bounds at once, which would otherwise run inside `openDocStore`'s call.
        const job: Promise<void> = new Promise((r) => setTimeout(r))
          .then(() => this.#backfill(ref))
          .finally(() => this.#jobs.delete(job));
        job.catch(() => undefined);
        this.#jobs.add(job);
        if (coll.declared.get(ix.name) === ix) waited.push(job);
      }
    }
    return Promise.all(waited);
  }

  /**
   * Fill a building index from the rows, then mark it ready. Any handle may
   * run it, and two at once put the same entries. A row whose bytes changed
   * since its chunk was scanned makes the chunk rescan: the write that changed
   * it diffed against the old row, so an entry both versions derive may be in
   * neither the write nor this index yet.
   * Each chunk commits only under the catalog it was planned against, so a
   * `clear`, which marks the index ready, makes the next chunk find it settled.
   * A range delete that removes the catalog ends the job: an index of the next
   * catalog under the same ids belongs to another lineage.
   * A crash leaves the index building and the next open starts over.
   * Progress is not stored, because storing it in the catalog would make
   * every concurrent writer retry once per chunk.
   */
  async #backfill(ref: IndexRef): Promise<void> {
    let from: Uint8Array | undefined;
    for (;;) {
      const bound = this.#bound;
      const now = building(bound, ref);
      if (!now) return;
      const [coll, ix] = now;
      const rowPrefix = coll.rows.prefix;
      const rows: Entry[] = [];
      const ids: Uint8Array[] = [];
      const derived: (readonly Entry[] | undefined)[] = [];
      let ops = 0;
      let bytes = 0;
      const range = { start: from ? after(from) : rowPrefix, endExclusive: tupleBounds(rowPrefix).endExclusive, limit: BACKFILL_ROWS };
      for await (const row of this.db.range(range)) {
        const id = row.key.subarray(rowPrefix.length);
        const doc = decodeDoc(row.value);
        const got = indexEntries(ix, id, doc);
        let entries = Array.isArray(got) ? got : undefined;
        let size = 0;
        if (entries) for (const e of entries) size += ROW_OVERHEAD + e.key.length + e.value.length;
        // One kv batch cannot hold these entries, or the delete of the document with them, so no step may write them.
        if (size > LIMITS.batchBytes || (entries && !deletable(row.key, [...entries, ...entriesOf(coll, id, doc, "stored", ix)]))) {
          entries = undefined;
          size = 0;
        }
        // Stop before the row that passes the bound: with it, the step could pass kv's batch limit.
        if (rows.length > 0 && bytes + size > BACKFILL_BYTES) break;
        rows.push(row);
        ids.push(id);
        derived.push(entries);
        if (!entries) continue;
        ops += entries.length;
        bytes += size;
        if (ops >= BACKFILL_OPS) break;
      }
      if (rows.length === 0) {
        await this.#editCatalog((c) => settleIndex(c, ref, { kind: "ready" }));
        return;
      }

      // The first row the index cannot hold fails it, unless a row before it shares a unique value.
      const bad = derived.indexOf(undefined);
      const puts: Entry[] = [];
      const claims: Claim[] = [];
      for (let i = 0; i < (bad < 0 ? rows.length : bad); i++) {
        for (const e of derived[i]!) {
          puts.push(e);
          if (ix.target.unique) claims.push([e.key, ids[i]!]);
        }
      }
      const out = await this.db.update(
        [CATALOG_KEY, ...rows.map((r) => r.key), ...claims.map((c) => c[0])],
        ([catalog, ...values], tx): Extract<IndexState, { kind: "failed" }> | typeof RETRY | undefined => {
          if (!sameCatalog(catalog, bound.bytes)) {
            this.#adopt(catalog);
            return RETRY;
          }
          if (rows.some((r, i) => !bytesEqual(values[i], r.value))) return RETRY;
          const clash = uniqueConflict(claims, values.slice(rows.length));
          if (clash) return { kind: "failed", reason: "unique", ids: clash.map((id) => idOf(id)) };
          if (bad >= 0) return { kind: "failed", reason: "value", ids: [idOf(ids[bad]!)] };
          for (const e of puts) tx.put(e.key, e.value);
          return undefined;
        },
      );
      if (out === RETRY) continue;
      if (out) {
        await this.#editCatalog((c) => settleIndex(c, ref, out));
        return;
      }
      from = rows.at(-1)!.key;
    }
  }
}
