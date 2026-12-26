import type { Entry } from "@opfs-lsm/kv";
import type { BoundCollection } from "./catalog.js";
import { followCollection, type CollectionChange, type FeedEvent } from "./changes.js";
import { decodeDocs, deletable, diffEntries, entriesOf, NONE, uniqueConflict, type Claim, type EncodedDoc, type StoredEntry } from "./derive.js";
import { DocStoreError, badDoc } from "./errors.js";
import { bytesEqual, concat, idOf, indexIdOf, keyString, parseId, utf8Bytes, withUtf8, type DocId } from "./keys.js";
import { QueryImpl, type Query, type Source, type Where } from "./query.js";
import type { EntryPageOf, Field, IdPage, IndexInfo, IndexQuery, JsonDoc, Page } from "./schema.js";
import { SnapshotReader, type CollectionSnapshot } from "./snapshot.js";
import type { Dir } from "./where.js";
import type { Planner, StoreCore, WritePlan } from "./store.js";

/**
 * `T` is the stored document. `In` is what a write takes, which differs from
 * `T` when the schema's validator has defaults or transforms.
 */
export interface Collection<T extends JsonDoc, Ix, In = T> {
  readonly name: string;
  /** The indexes this handle's schema declares for the collection, by name. */
  readonly indexes: ReadonlyMap<string, IndexInfo>;

  /** The stored document, or undefined. */
  get(id: string): Promise<T | undefined>;
  /** In the order of `ids`. One read: every row sees the same writes. */
  getMany(ids: readonly string[]): Promise<(T | undefined)[]>;

  /** Upsert. See `putMany`. */
  put(doc: In): Promise<void>;
  /**
   * Upsert every document in one kv transaction: all land or none do. In a
   * collection with an index, a document whose stored bytes would not change
   * writes nothing. A collection with no index reads no row and writes every
   * document. Throws DocStoreError "document" on a bad or repeated id or a
   * value an index cannot hold, "unique" if two documents would share a
   * unique value, "invalid" if the collection's validator rejects one or
   * returns a Promise, and kv's ConstraintError over kv's batch limits. With
   * a validator, each document is stored as the validator's output.
   */
  putMany(docs: readonly In[]): Promise<void>;
  /**
   * Read-modify-write one document. `fn` gets the stored form and returns
   * the next document with the same id. It may run more than once, so it
   * must be pure. Returns the stored form of the result, or undefined if
   * there was no document (then `fn` does not run).
   */
  modify(id: string, fn: (doc: T) => In): Promise<T | undefined>;
  /**
   * Read-modify-write several documents in one kv transaction, so no write
   * from this handle, another handle or another tab lands between the read
   * and the write. `fn` gets the stored forms in the order of `ids`
   * (undefined: no document) and returns one entry per id: a document to
   * store, whose id must be that slot's id, `null` to delete, or `undefined`
   * to leave as is. A slot left as is still counts as read: if its document
   * changed meanwhile, `fn` runs again. `fn` may run more than once, so it
   * must be pure. Throws DocStoreError "document" for a repeated id, a result
   * of the wrong length, or a document under another id, and writes nothing.
   * Other errors are those of `putMany`.
   */
  modifyMany(
    ids: readonly string[],
    fn: (docs: readonly (T | undefined)[]) => readonly (In | null | undefined)[],
  ): Promise<void>;

  /** True if there was a document. */
  delete(id: string): Promise<boolean>;
  /** One transaction. Returns how many of the distinct ids existed. */
  deleteMany(ids: readonly string[]): Promise<number>;
  /**
   * Remove every document and index entry with one kv range delete, in the
   * batch that writes the catalog, so every reader and writer stops seeing
   * them at once. The cost does not depend on the size.
   */
  clear(): Promise<void>;

  /**
   * A query of the documents that fit `where`: a value, a list of values, a
   * range or the words of a text per field. It reads through the index that
   * suits it, and through the rows when none does. See `Query`.
   */
  where(where: Where<T>): Query<T>;
  /** A query of every document, ordered by `field`, then by id. */
  orderBy(field: Field<T>, dir?: Dir): Query<T>;

  /**
   * One page of documents in index order (`reverse`: descending). `next` is
   * set iff more entries follow; pass it as `after`. A multi index returns a
   * document once per matching element. A slot of `eq` can be a list of
   * values: the order is then that of the fields after `eq`, then the id, and
   * a document found under two of the values comes once.
   */
  query(q: IndexQuery<T, Ix>): Promise<Page<T>>;
  /** As `query`, without reading the documents. */
  queryIds(q: IndexQuery<T, Ix>): Promise<IdPage>;
  /**
   * As `queryIds`, and each entry also carries the values its index orders
   * it by. No document is read.
   */
  queryEntries<I extends (keyof Ix & string) | undefined = undefined>(
    q: IndexQuery<T, Ix> & { readonly index?: I | undefined },
  ): Promise<EntryPageOf<T, Ix, I>>;
  /** How many results `query` would return, from `offset` and stopping at `limit` if given. */
  count(q: IndexQuery<T, Ix>): Promise<number>;

  /**
   * Reads from one kv snapshot: every read in `body` sees the same state,
   * whatever is written meanwhile. `body` runs once. A write made inside
   * `body` is not visible to its snapshot.
   */
  view<R>(body: (snap: CollectionSnapshot<T, Ix>) => Promise<R>): Promise<R>;
  /**
   * Every change to this collection's documents, from this handle, other
   * handles and other tabs, in kv seq order. A change gives the document
   * after it. Returns the unsubscribe function. To read the collection and
   * then follow it without a hole, subscribe first, then `view`, and ignore
   * events with a seq at or below `snap.seq`.
   */
  changes(listener: (change: CollectionChange<T>) => void): () => void;
}

/** What a write makes of one row: a document to store, null for no row, undefined to leave the row as it is. */
type Slot = EncodedDoc | null | undefined;

type ChangeRows = (
  rows: readonly (Uint8Array | undefined)[],
  idbs: readonly Uint8Array[],
) => readonly [
  next: readonly Slot[],
  /** The entries of each stored row, from a write that parsed the rows itself. */
  before?: readonly (readonly StoredEntry[])[],
];

/** What each row became, and how many of the rows existed. */
type Written = readonly [next: readonly Slot[], existed: number];

const noDupes = (ids: readonly string[]) => {
  if (new Set(ids).size !== ids.length) badDoc("duplicate id");
};

/**
 * The transaction of every write but `putRows`. It reads the rows `ids`,
 * takes from `change` what each becomes, and writes the rows whose bytes
 * differ with the index entries that differ. `change` is the slots
 * themselves when they do not depend on the rows.
 *
 * A unique key belongs to the row its value names. A row takes a key that
 * is free, or that a row of this write lets go of, so every delete goes out
 * before any put. Given slots name their unique keys before the body runs,
 * so the plan asks for the owners with the rows. Slots that `change` makes
 * from the rows name them only in the body, which reads the owners with
 * `tx.read`. While a unique index builds, two old rows may share a value,
 * and the entry belongs to whichever row the backfill reached first: a row
 * then removes a unique entry only after reading, with `tx.read` too, that
 * it owns it. Once the index is ready, a row's unique entries are its own.
 */
function planRows(
  coll: BoundCollection,
  ids: readonly DocId[],
  change: readonly Slot[] | ChangeRows,
): WritePlan<Written> {
  const indexed = coll.maintained.length > 0;
  const idbs = ids.map(utf8Bytes);
  const rowKeys = idbs.map((b) => concat(coll.rows.prefix, b));
  const uniques = coll.maintained.filter((p) => p.target.unique);
  /** The unique index `key` is an entry of, if it is one. */
  const uniqueOf = (key: Uint8Array) => uniques.find((p) => p.id === indexIdOf(key));
  let changeOf: ChangeRows;
  /** The entries of slots that are given: derived once, however often the body runs. */
  let after: (readonly Entry[])[] | undefined;
  /** Where the owner of each unique entry of `after` comes in the values, after the rows. */
  const asked = new Map<Entry, number>();
  if (typeof change === "function") changeOf = change;
  else {
    const given: readonly [readonly Slot[]] = [change];
    changeOf = () => given;
    if (indexed) after = change.map((d, i) => (d ? entriesOf(coll, idbs[i]!, d.doc, "next") : NONE));
    for (const entries of after ?? []) {
      for (const e of entries) if (uniqueOf(e.key)) asked.set(e, rowKeys.length + asked.size);
    }
  }

  return [
    asked.size > 0 ? [...rowKeys, ...Array.from(asked.keys(), (e) => e.key)] : rowKeys,
    (rows, tx) => {
      const [next, before] = changeOf(rows, idbs);
      const changed: number[] = [];
      let existed = 0;
      for (let i = 0; i < next.length; i++) {
        const doc = next[i];
        const old = rows[i];
        if (old) existed++;
        if (doc !== undefined && !(doc ? bytesEqual(old, doc.bytes) : old === undefined)) changed.push(i);
      }

      const removes: Uint8Array[] = [];
      const writes: Entry[] = [];
      if (indexed) {
        const claims: Claim[] = [];
        /** The stored value of each claim's key. */
        const owners: (Uint8Array | undefined)[] = [];
        /** Unique entries of a building index, removed only if their row owns them. */
        const ifOwned: Claim[] = [];
        const olds = before ? undefined : decodeDocs(changed.map((i) => rows[i]));
        for (let c = 0; c < changed.length; c++) {
          const i = changed[c]!;
          const id = idbs[i]!;
          const doc = next[i];
          const old = olds?.[c];
          const was = before ? before[i]! : old ? entriesOf(coll, id, old, "stored") : NONE;
          const now = !doc ? NONE : after ? after[i]! : entriesOf(coll, id, doc.doc, "next");
          if (!deletable(rowKeys[i]!, now)) badDoc(`"${ids[i]}" too large to delete`);
          const diff = diffEntries(was, now);
          for (const key of diff.remove) {
            if (uniqueOf(key)?.building) ifOwned.push([key, id]);
            else removes.push(key);
          }
          for (const e of diff.write) {
            writes.push(e);
            if (!uniqueOf(e.key)) continue;
            claims.push([e.key, id]);
            if (after) owners.push(rows[asked.get(e)!]);
          }
        }
        // What only the stored rows decide is read here.
        const late = after ? ifOwned : [...claims, ...ifOwned];
        if (late.length > 0) {
          const read = tx.read(late.map((c) => c[0]));
          const from = read.length - ifOwned.length;
          for (let j = 0; j < from; j++) owners.push(read[j]);
          ifOwned.forEach((k, j) => {
            if (bytesEqual(read[from + j], k[1])) removes.push(k[0]);
          });
        }
        if (claims.length > 0) {
          // Only a key another row holds asks, so the usual write builds no set.
          let released: Set<string> | undefined;
          const clash = uniqueConflict(claims, owners, (key) => (released ??= new Set(removes.map(keyString))).has(keyString(key)));
          if (clash) {
            const ids = [idOf(clash[0]), idOf(clash[1])];
            throw new DocStoreError("unique", `"${ids[0]}" and "${ids[1]}" share unique value`, ids);
          }
        }
      }

      for (const i of changed) {
        const doc = next[i];
        if (doc) tx.put(rowKeys[i]!, doc.bytes);
        else tx.delete(rowKeys[i]!);
      }
      for (const k of removes) tx.delete(k);
      for (const e of writes) tx.put(e.key, e.value);
      return [next, existed];
    },
  ];
}

export function putPlanner(encode: (docs: readonly unknown[]) => EncodedDoc[], docs: readonly unknown[]): Planner<Written> {
  const encoded = encode(docs);
  const ids = encoded.map((e) => e.id);
  noDupes(ids);
  return (coll) => (coll.maintained.length > 0 ? planRows(coll, ids, encoded) : putRows(coll, encoded));
}

/** The transaction that puts `docs` into a collection with no index. There is no entry to diff, so it reads no row and counts none. */
function putRows(coll: BoundCollection, docs: readonly EncodedDoc[]): WritePlan<Written> {
  return [
    [],
    (_, tx) => {
      for (const doc of docs) tx.put(withUtf8(coll.rows.prefix, doc.id), doc.bytes);
      return [docs, 0];
    },
  ];
}

export function modifyPlanner<T, In>(
  encode: (docs: readonly unknown[]) => EncodedDoc[],
  ids: readonly string[],
  fn: (docs: readonly (T | undefined)[]) => readonly (In | null | undefined)[],
): Planner<Written> {
  const docIds = ids.map(parseId);
  noDupes(docIds);
  return (coll) =>
    planRows(coll, docIds, (rows, idbs) => {
      const docs = decodeDocs(rows);
      // Before `fn`, which may change the objects it is given.
      const before = docs.map((doc, i) => (doc ? entriesOf(coll, idbs[i]!, doc, "stored") : NONE));
      const out = fn(docs as unknown as (T | undefined)[]);
      if (!Array.isArray(out) || out.length !== docIds.length) badDoc("bad fn result");
      const encoded = encode(out.filter((d) => d !== undefined && d !== null));
      let k = 0;
      const next = out.map((d, i): Slot => {
        if (d === undefined || d === null) return d;
        const doc = encoded[k++]!;
        if (doc.id !== docIds[i]) badDoc(`id mismatch "${doc.id}"`);
        return doc;
      });
      return [next, before];
    });
}

export function deletePlanner(ids: readonly string[]): Planner<Written> {
  const distinct = [...new Set(ids.map(parseId))];
  const gone = distinct.map(() => null);
  return (coll) => planRows(coll, distinct, gone);
}

export function createCollection<T extends JsonDoc, Ix, In>(
  store: StoreCore,
  name: string,
  indexes: ReadonlyMap<string, IndexInfo>,
  encode: (docs: readonly unknown[]) => EncodedDoc[],
): Collection<T, Ix, In> {
  const [db, , , collectionAt, collectionNow, , write, clear] = store;
  /** The reads of queries in flight. */
  const reads = new Set<Promise<unknown>>();
  /** Every watcher of this handle shares one `changes` listener, so an event's documents are parsed once. */
  const watchers = new Set<(event: FeedEvent) => void>();
  let unfollow: (() => void) | undefined;

  const viewStored = <R>(body: (snap: SnapshotReader) => Promise<R>): Promise<R> =>
    db.view((snap) => {
      const coll = collectionAt(snap, name);
      const run = (c: BoundCollection) => body(new SnapshotReader(snap, c));
      return coll instanceof Promise ? coll.then(run) : run(coll);
    });
  /** The same reads, with the documents and queries typed as the schema declares them. */
  const view = viewStored as unknown as Collection<T, Ix>["view"];

  /** What a query takes of this handle. A query is built and run over stored documents, whatever `T` is. */
  const source: Source = [
    () => collectionNow(name)?.ready ?? indexes,
    // A count scans every entry it counts in one go. So it lets the reads asked with it start, then waits for the
    // reads in flight, not for later ones: watchers that keep reading would hold it back for good.
    async (body, afterReads) => {
      if (afterReads) {
        await 0;
        await Promise.allSettled([...reads]);
      }
      const read = viewStored(body);
      const done = () => reads.delete(read);
      reads.add(read);
      read.then(done, done);
      return read;
    },
    (listener) => {
      unfollow ??= followCollection<JsonDoc>(store, name, (event) => {
        for (const watcher of watchers) watcher(event);
      });
      watchers.add(listener);
      return () => {
        watchers.delete(listener);
        if (watchers.size > 0) return;
        unfollow!();
        unfollow = undefined;
      };
    },
  ];

  const all = () => new QueryImpl(source) as unknown as Query<T>;
  const putMany = async (docs: readonly In[]): Promise<void> => {
    await write(name, putPlanner(encode, docs));
  };
  const deleteMany = async (ids: readonly string[]): Promise<number> => (await write(name, deletePlanner(ids)))[1];

  return {
    name,
    indexes,
    get: (id) => view((snap) => snap.get(id)),
    getMany: (ids) => view((snap) => snap.getMany(ids)),
    put: (doc) => putMany([doc]),
    putMany,
    async modify(id, fn) {
      const [[slot]] = await write(name, modifyPlanner<T, In>(encode, [id], ([doc]) => [doc === undefined ? undefined : fn(doc)]));
      return slot ? (slot.doc as unknown as T) : undefined;
    },
    async modifyMany(ids, fn) {
      await write(name, modifyPlanner(encode, ids, fn));
    },
    delete: async (id) => (await deleteMany([id])) > 0,
    deleteMany,
    clear: () => clear(name),
    where: (where) => all().where(where),
    orderBy: (field, dir) => all().orderBy(field, dir),
    query: (q) => view((snap) => snap.query(q)),
    queryIds: (q) => view((snap) => snap.queryIds(q)),
    queryEntries: (q) => view((snap) => snap.queryEntries(q)),
    count: (q) => view((snap) => snap.count(q)),
    view,
    changes: (listener) => followCollection<T>(store, name, listener),
  };
}
