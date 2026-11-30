import { openDb, prefixBound, type BatchTx, type ChangeEvent, type Db, type Entry, type OpenOptions, type UpdateTx, type ViewSnapshot } from "@opfs-lsm/kv";
import { tupleBounds } from "@opfs-lsm/kv/tuple";
import {
  bind,
  clearCollection,
  encodeCatalog,
  normalizeSchema,
  parseCatalog,
  reconcile,
  sameCatalog,
  settleIndex,
  type Bound,
  type BoundCollection,
  type DeclaredSchema,
  type Edit,
  type IndexPlan,
  type IndexState,
  type StoredCatalog,
} from "./catalog.js";
import { CollectionImpl, type Collection } from "./collection.js";
import { decodeDoc, docEncoder, entriesOf, indexEntries, uniqueConflict, type Claim } from "./derive.js";
import { DocStoreError } from "./errors.js";
import { CATALOG_KEY, after, bytesEqual, idOf, touches, type CollectionId, type IndexId } from "./keys.js";
import type { CollectionName, DocOf, IndexesOf, InputOf, Schema } from "./schema.js";

export interface DocStore<S extends Schema> {
  /** The kv database the store keeps its documents in, to share with other packages. Keys starting with 0x64 belong to this package. */
  readonly db: Db;
  /** A typed handle. Operations on a collection the stored catalog lacks throw "schema". */
  collection<C extends CollectionName<S>>(name: C): Collection<DocOf<S, C>, IndexesOf<S, C>, InputOf<S, C>>;
  /** Resolves when this handle's background backfills have finished. */
  whenIdle(): Promise<void>;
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
  const { db, version: _version, collections, drop: _drop, ...open } = options;
  if (!db === !open.name) throw new DocStoreError("schema", "openDocStore takes a name or a db");
  const declared = normalizeSchema(options);
  const kv = db ?? (await openDb(open as OpenOptions));
  try {
    // A plain read first: the readwrite transaction runs only when the catalog has to change.
    const read = await kv.get(CATALOG_KEY);
    let known: { bytes: Uint8Array; catalog: StoredCatalog } | undefined;
    try {
      const readCatalog = read && parseCatalog(read);
      if (readCatalog && !reconcile(readCatalog, declared)) known = { bytes: read!, catalog: readCatalog };
    } catch {
      // The read can lag another tab's catalog write: the transaction, at the head, throws for good.
    }
    const { bytes, catalog } =
      known ??
      (await kv.update([CATALOG_KEY], ([stored], tx) => {
        const current = stored && parseCatalog(stored);
        const next = reconcile(current, declared);
        if (!next) return { bytes: stored!, catalog: current! };
        return { bytes: storeEdit(tx, next), catalog: next.catalog };
      }));
    const store = new DocStoreImpl<S>(kv, !db, declared, bind(bytes, catalog, declared), collections);
    await store.startBackfills();
    return store;
  } catch (err) {
    if (!db) await kv.close();
    throw err;
  }
}

export type WritePlan<R> = {
  /** Point keys the body reads, after CATALOG_KEY, which the store puts first. */
  readonly keys: readonly Uint8Array[];
  /** Runs inside kv's `update` with the values of `keys`, and reads any other key with `tx.read`. */
  readonly apply: (values: readonly (Uint8Array | undefined)[], tx: UpdateTx) => R;
};

/** What the body of an `update` returns to plan again, after the stored catalog or a row it read changed. The body writes nothing else into `tx`, except a catalog it recreates. */
const RETRY: unique symbol = Symbol("retry");

export interface StoreCore {
  readonly db: Db;
  /** The seq of the last record kv announced. A write that resolved is at or below it. */
  readonly head: number;
  /** Per change feed: the read to wait for while its feed of collection `name` has not shown the record at `seq`. */
  readonly feeds: Set<(name: string, seq: number) => Promise<unknown> | undefined>;
  /** The collection in the catalog that `snap` holds. A promise only when the catalog has to be read. */
  collectionAt(snap: ViewSnapshot, name: string): BoundCollection | Promise<BoundCollection>;
  /** The collection in this handle's latest catalog, or undefined when it has none. */
  collectionNow(name: string): BoundCollection | undefined;
  /** The collection in catalog `bytes`, which a record or a snapshot holds. */
  collectionIn(bytes: Uint8Array | undefined, name: string): BoundCollection;
  /** One kv `update`, planned against this handle's catalog and planned again whenever the stored catalog differs. */
  write<R>(name: string, planner: (coll: BoundCollection) => WritePlan<R>): Promise<R>;
  clear(name: string): Promise<void>;
}

const BACKFILL_ROWS = 500;
const BACKFILL_OPS = 8_000;
const BACKFILL_BYTES = 4 * 1024 * 1024;
/** What kv's batch limit counts for an op besides its key and value. */
const OP_BYTES = 256;
/** kv's batch limit, counting keys, values, and `OP_BYTES` per op. */
const KV_BATCH_BYTES = 8 * 1024 * 1024;

function collectionOf(bound: Bound, name: string): BoundCollection {
  const coll = bound.collections.get(name);
  if (!coll) throw new DocStoreError("schema", `the stored catalog has no collection "${name}"`);
  return coll;
}

const NO_CATALOG = new Uint8Array(0);

/** Write `edit` into `tx`: the catalog, then a range delete for each prefix it drops. Returns the catalog's bytes. */
function storeEdit(tx: BatchTx, edit: Edit): Uint8Array {
  const bytes = encodeCatalog(edit.catalog);
  tx.put(CATALOG_KEY, bytes);
  // Not `tupleBounds`: index id 255 is `64 CC CC FF`, which `tupleBounds(64 CC CC)` would exclude.
  for (const prefix of edit.drop) tx.deleteRange(prefixBound(prefix));
  return bytes;
}

/** The collection and the plan of an index while it is building. By ids, as `settleIndex` names it. */
function building(bound: Bound, collection: CollectionId, index: IndexId): { readonly coll: BoundCollection; readonly plan: IndexPlan } | undefined {
  for (const coll of bound.collections.values()) {
    if (coll.id !== collection) continue;
    const plan = coll.maintained.find((p) => p.id === index);
    return plan?.state.kind === "building" ? { coll, plan } : undefined;
  }
  return undefined;
}

class DocStoreImpl<S extends Schema> implements DocStore<S>, StoreCore {
  private readonly jobs = new Set<Promise<void>>();
  readonly feeds: StoreCore["feeds"] = new Set();
  head = 0;
  /**
   * The kv seq whose state has `bound` as its catalog, or NaN when none is
   * known, as at open, whose catalog read has no seq. A handle reads one
   * state at each seq, so a snapshot at this seq needs no catalog read. kv
   * can read a record before it announces it, so a snapshot past this seq
   * reads its own catalog.
   */
  private syncedAt = NaN;
  /** Counts the calls of `move`, so a read can tell that none ran while it waited. */
  private moves = 0;

  constructor(
    readonly db: Db,
    /** `openDocStore` opened `db`, so `close` closes it. */
    private readonly ownsDb: boolean,
    private readonly declared: DeclaredSchema,
    private bound: Bound,
    private readonly decls: Schema["collections"],
  ) {
    // The listener lets the store go once nothing else holds it, and kv drops the listener when it closes.
    const store = new WeakRef(this);
    const off = db.changes((event) => {
      const live = store.deref();
      if (live) live.follow(event);
      else off();
    });
  }

  /** The one place `bound` and `syncedAt` change, so they always change together. */
  private move(bound: Bound, syncedAt: number): void {
    this.bound = bound;
    this.syncedAt = syncedAt;
    this.moves++;
  }

  /** Move along the records kv announces. */
  private follow(event: ChangeEvent): void {
    // The catalog may have changed in records that kv never announced.
    if (event.kind === "gap") this.move(this.bound, NaN);
    if (event.kind !== "append") return;
    this.head = event.seq;
    // A read ahead of the feed bound a state that already holds a record at or below `syncedAt`.
    if (event.seq <= this.syncedAt) return;
    // A record with no catalog op has the catalog of the seq before it.
    let next = event.seq === this.syncedAt + 1 ? this.bound : undefined;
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
        // Copied: the bytes are a view of a memtable chunk, which `bound` would keep alive.
        next = this.boundIn(op.type === "put" ? op.value.slice() : undefined);
      } catch {
        // A catalog this library cannot read: the read that meets it throws.
        next = undefined;
      }
    }
    this.move(next ?? this.bound, next ? event.seq : NaN);
  }

  collection<C extends CollectionName<S>>(name: C): Collection<DocOf<S, C>, IndexesOf<S, C>, InputOf<S, C>> {
    const encode = docEncoder(name, this.decls[name]?.validator);
    return new CollectionImpl(this, name, this.declared.collections.get(name) ?? new Map(), encode);
  }

  async whenIdle(): Promise<void> {
    while (this.jobs.size > 0) await Promise.all(this.jobs);
  }

  async close(): Promise<void> {
    if (this.ownsDb) await this.db.close();
  }

  collectionNow(name: string): BoundCollection | undefined {
    return this.bound.collections.get(name);
  }

  collectionAt(snap: ViewSnapshot, name: string): BoundCollection | Promise<BoundCollection> {
    return snap.seq === this.syncedAt ? collectionOf(this.bound, name) : this.readCatalog(snap, name);
  }

  collectionIn(bytes: Uint8Array | undefined, name: string): BoundCollection {
    return collectionOf(this.boundIn(bytes), name);
  }

  private async readCatalog(snap: ViewSnapshot, name: string): Promise<BoundCollection> {
    const moves = this.moves;
    // Read where it is stored: the catalog is nearly always the one already bound.
    const [read] = await snap.getMany([CATALOG_KEY], (bytes) =>
      sameCatalog(bytes, this.bound.bytes) ? this.bound : this.boundIn(bytes.slice()),
    );
    const bound = read ?? this.boundIn(undefined);
    // The store stood still since the snapshot was taken, so it holds no catalog newer than this one.
    if (moves === this.moves) this.move(bound, snap.seq);
    return collectionOf(bound, name);
  }

  async write<R>(name: string, planner: (coll: BoundCollection) => WritePlan<R>): Promise<R> {
    for (let synced = false; ; ) {
      const bound = this.bound;
      let plan: WritePlan<R>;
      try {
        plan = planner(collectionOf(bound, name));
      } catch (err) {
        // The planner reads this handle's state, which can lag another tab's write: its error holds once it has read every write acked before the call.
        if (synced) throw err;
        await this.db.sync();
        // A catalog write that a flush folded reaches the feed as a gap, which does not say what it wrote.
        this.adopt(await this.db.get(CATALOG_KEY));
        synced = true;
        continue;
      }
      const out = await this.db.update([CATALOG_KEY, ...plan.keys], ([catalog, ...values], tx) => {
        if (!catalog) {
          storeEdit(tx, reconcile(undefined, this.declared)!);
          return RETRY;
        }
        if (!sameCatalog(catalog, bound.bytes)) {
          this.adopt(catalog);
          return RETRY;
        }
        return plan.apply(values, tx);
      });
      if (out === RETRY) continue;
      await this.shown(name);
      return out;
    }
  }

  /**
   * Resolves once every change feed of `name` has shown the records kv
   * announced so far, a resolved write's among them. A feed that reads
   * meanwhile holds the events behind the read, so this waits for the reads
   * that hold those records, and for no later one.
   */
  private async shown(name: string): Promise<void> {
    const head = this.head;
    for (const feed of this.feeds) for (let read, last; (read = feed(name, head)) !== last; ) await (last = read);
  }

  /**
   * The range delete goes in the batch that writes the catalog, so no write
   * commits against the old catalog after it, and a backfill of the
   * collection retries, then finds its index ready.
   */
  clear(name: string): Promise<void> {
    return this.editCatalog((c) => clearCollection(c, name)).then(() => this.shown(name));
  }

  /**
   * Apply a transition in one `update([CATALOG_KEY])`. Transitions return
   * undefined once applied, so a repeat writes nothing. `bound` holds the
   * result once this resolves: kv announces a write before it resolves it
   * (the contract on kv's `ChangeEvent`), and `follow` binds it.
   */
  private async editCatalog(edit: (c: StoredCatalog) => Edit | undefined): Promise<void> {
    await this.db.update([CATALOG_KEY], ([stored], tx) => {
      const next = edit(this.adopt(stored).catalog);
      if (next) storeEdit(tx, next);
    });
  }

  /** The catalog `bytes` bound, or `bound` itself when it is the same catalog. Leaves `bound` alone. */
  private boundIn(bytes: Uint8Array | undefined): Bound {
    if (!bytes) return bind(NO_CATALOG, reconcile(undefined, this.declared)!.catalog, this.declared);
    return sameCatalog(bytes, this.bound.bytes) ? this.bound : bind(bytes, parseCatalog(bytes), this.declared);
  }

  /** Bind `bytes`, which a write read at the head of the log. kv does not say at which seq. */
  private adopt(bytes: Uint8Array | undefined): Bound {
    const bound = this.boundIn(bytes);
    if (bound !== this.bound) this.move(bound, NaN);
    return bound;
  }

  /** Start a backfill for every building index. Resolves once the declared ones are ready. */
  startBackfills(): Promise<unknown> {
    const declared: Promise<void>[] = [];
    for (const coll of this.bound.collections.values()) {
      for (const plan of coll.maintained) {
        if (plan.state.kind !== "building") continue;
        // Start on the next task: kv's first scan copies every memtable row in its
        // bounds at once, which would otherwise run inside `openDocStore`'s call.
        const job: Promise<void> = new Promise((r) => setTimeout(r))
          .then(() => this.backfill(coll.id, plan.id))
          .finally(() => this.jobs.delete(job));
        job.catch(() => undefined);
        this.jobs.add(job);
        if (coll.readable.get(plan.name) === plan) declared.push(job);
      }
    }
    return Promise.all(declared);
  }

  /**
   * Fill a building index from the rows, then mark it ready. Any handle may
   * run it, and two at once put the same entries. A row whose bytes changed
   * since its chunk was scanned makes the chunk rescan: the write that changed
   * it diffed against the old row, so an entry both versions derive may be in
   * neither the write nor this index yet.
   * Each chunk commits only under the catalog it was planned against, so a
   * `clear`, which marks the index ready, makes the next chunk find it settled.
   * A crash leaves the index building and the next open starts over.
   * Progress is not stored, because storing it in the catalog would make
   * every concurrent writer retry once per chunk.
   */
  private async backfill(collection: CollectionId, index: IndexId): Promise<void> {
    let from: Uint8Array | undefined;
    for (;;) {
      const bound = this.bound;
      const now = building(bound, collection, index);
      if (!now) return;
      const { coll, plan } = now;
      const rowPrefix = coll.rows.prefix;
      const rows: Entry[] = [];
      const derived: (Entry[] | undefined)[] = [];
      let ops = 0;
      let bytes = 0;
      const range = { start: from ? after(from) : rowPrefix, endExclusive: tupleBounds(rowPrefix).endExclusive, limit: BACKFILL_ROWS };
      for await (const row of this.db.range(range)) {
        const id = row.key.subarray(rowPrefix.length);
        const doc = decodeDoc(row.value);
        const got = indexEntries(plan, id, doc);
        let entries = Array.isArray(got) ? got : undefined;
        let size = 0;
        // The delete of the document: its row, and its entries in every maintained index, this one's included.
        let del = OP_BYTES + row.key.length;
        if (entries) {
          for (const e of entries) size += OP_BYTES + e.key.length + e.value.length;
          for (const e of entriesOf(coll, id, doc, "stored")) del += OP_BYTES + e.key.length;
        }
        // One kv batch cannot hold these entries, or the delete with them, so no step may write them.
        if (size > KV_BATCH_BYTES || del > KV_BATCH_BYTES) {
          entries = undefined;
          size = 0;
        }
        // Stop before the row that passes the bound: with it, the step could pass kv's batch limit.
        if (rows.length > 0 && bytes + size > BACKFILL_BYTES) break;
        rows.push(row);
        derived.push(entries);
        if (!entries) continue;
        ops += entries.length;
        bytes += size;
        if (ops >= BACKFILL_OPS) break;
      }
      if (rows.length === 0) {
        await this.editCatalog((c) => settleIndex(c, collection, index, { kind: "ready" }));
        return;
      }

      // The first row the index cannot hold fails it, unless a row before it shares a unique value.
      const bad = derived.indexOf(undefined);
      const ids = rows.map((r) => r.key.subarray(rowPrefix.length));
      const puts: Entry[] = [];
      const claims: Claim[] = [];
      for (let i = 0; i < (bad < 0 ? rows.length : bad); i++) {
        for (const e of derived[i]!) {
          puts.push(e);
          if (plan.target.unique) claims.push({ key: e.key, id: ids[i]! });
        }
      }
      const out = await this.db.update(
        [CATALOG_KEY, ...rows.map((r) => r.key), ...claims.map((c) => c.key)],
        ([catalog, ...values], tx): Extract<IndexState, { kind: "failed" }> | typeof RETRY | undefined => {
          if (!sameCatalog(catalog, bound.bytes)) {
            this.adopt(catalog);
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
        await this.editCatalog((c) => settleIndex(c, collection, index, out));
        return;
      }
      from = rows.at(-1)!.key;
    }
  }
}
