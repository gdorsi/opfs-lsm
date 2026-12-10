import { ClosedError, type ChangeEvent, type ChangeOp } from "@opfs-lsm/kv";
import { declaredIndex, parseCatalog, type BoundCollection, type BoundIndex } from "./catalog.js";
import { decodeDocs, indexEntries, type StoredDoc } from "./derive.js";
import { badQuery } from "./errors.js";
import {
  CATALOG_KEY,
  bytesEqual,
  compareBytes,
  decodeEntries,
  hasPrefix,
  idOf,
  keyId,
  keyString,
  rowPrefix,
  touches,
  utf8Bytes,
  type CollectionId,
} from "./keys.js";
import { keyOnly, type IndexEntry, type JsonDoc } from "./schema.js";
import type { StoreCore } from "./store.js";

/** Why kv closed: "close" for the kv handle's `close()`, "destroyed" when its database was removed. */
export type ClosedReason = Extract<ChangeEvent, { kind: "closed" }>["reason"];

/** The documents of an event are parsed together on the first access to any `doc`, so a listener that only needs `id` pays no JSON.parse. `deleted` tells a delete from a put without parsing. */
export type DocChange<T extends JsonDoc> = {
  readonly id: string;
  readonly deleted: boolean;
  /** The stored form after the change. Undefined for a delete. */
  readonly doc: T | undefined;
};

export type CollectionChange<T extends JsonDoc> =
  | { readonly kind: "append"; readonly seq: number; readonly changes: readonly DocChange<T>[] }
  /** What the listener holds may be stale: read again. Sent for kv's `gap`, when the collection was cleared or dropped, and for any range delete over its documents. */
  | { readonly kind: "gap" }
  /** The last event. */
  | { readonly kind: "closed"; readonly reason: ClosedReason };

/** What the feed sends: a `CollectionChange` whose changes can tell the entries before them, which live queries read. */
export type FeedEvent<T extends JsonDoc = JsonDoc> =
  | Exclude<CollectionChange<T>, { readonly kind: "append" }>
  | { readonly kind: "append"; readonly seq: number; readonly changes: readonly Change<T>[] };

/** One index's ops in a run, by document id. */
type EntryOps = Map<string, { readonly removed: Uint8Array[]; readonly added: Uint8Array[] }>;

/**
 * The ops of one kv record that one catalog describes: the rows, parsed
 * together on the first access to any document, since a listener reads every
 * document of an event or none, and the collection's index entries, grouped
 * by index on the first `before` that asks for one.
 */
class Run {
  readonly puts: Uint8Array[] = [];
  /** The record's other puts and dels: `group` keeps an index's by its prefix. */
  readonly entries: Exclude<ChangeOp, { readonly type: "deleteRange" }>[] = [];
  private docs: (StoredDoc | undefined)[] | undefined;
  private coll: BoundCollection | undefined;
  private readonly byIndex = new Map<string, EntryOps>();

  constructor(private readonly bound: () => BoundCollection) {}

  doc(slot: number): StoredDoc {
    return (this.docs ??= decodeDocs(this.puts))[slot]!;
  }

  /** The document's entries in `index` before the change: what the write removed, and what it holds now that the write did not add. */
  before(index: string, id: string, slot: number | undefined): IndexEntry[] {
    const ix = this.ix(index);
    let ops = this.byIndex.get(index);
    if (!ops) this.byIndex.set(index, (ops = this.group(ix)));
    const mine = ops.get(id);
    const keys = mine ? mine.removed.slice() : [];
    if (slot !== undefined) {
      const now = indexEntries(ix, utf8Bytes(id), this.doc(slot));
      const added = new Set(mine?.added.map(keyString));
      if (Array.isArray(now)) for (const e of now) if (!added.has(keyString(e.key))) keys.push(e.key);
    }
    keys.sort(compareBytes);
    return decodeEntries(ix.target, keys.map((key) => ({ key, value: undefined })), 0);
  }

  private ix(index: string): BoundIndex {
    // A building index is written like a ready one, so before reads it too.
    const ix = declaredIndex((this.coll ??= this.bound()), index);
    if (!keyOnly(ix.target)) badQuery(`before cannot read "${index}"`);
    return ix;
  }

  private group(ix: BoundIndex): EntryOps {
    const out: EntryOps = new Map();
    for (const op of this.entries) {
      if (!hasPrefix(op.key, ix.target.prefix)) continue;
      const id = keyId(ix.target, op.key);
      let mine = out.get(id);
      if (!mine) out.set(id, (mine = { removed: [], added: [] }));
      (op.type === "del" ? mine.removed : mine.added).push(op.key);
    }
    return out;
  }
}

export class Change<T extends JsonDoc = JsonDoc> implements DocChange<T> {
  readonly deleted: boolean;
  declare readonly doc: T | undefined;
  readonly #slot: number | undefined;
  readonly #run: Run;

  /** `slot` is the change's place in the run's rows. `doc` is an own getter, so a copy of the change, such as `postMessage` makes, keeps it. */
  constructor(
    readonly id: string,
    slot: number | undefined,
    run: Run,
  ) {
    this.deleted = slot === undefined;
    this.#slot = slot;
    this.#run = run;
    Object.defineProperty(this, "doc", {
      enumerable: true,
      get: () => (slot === undefined ? undefined : (run.doc(slot) as unknown as T)),
    });
  }

  /**
   * The entries the document had in `index` before the change, in index
   * order, as `queryEntries` gives them: none when it did not exist or was
   * not in the index. They come from the index entries the write removed and
   * added, and from `doc` for an index the write left alone, so nothing is
   * read. `index` is a sorted or multi index that is not unique and includes
   * no field: a write can replace the value of any other entry in place, and
   * the key of a unique entry does not name its document. Throws
   * DocStoreError "query" for any other index, and "schema" or
   * "index-failed" when the catalog of the change holds the index otherwise
   * than this handle declares it, as a query does, but not while it builds.
   */
  before(index: string): IndexEntry[] {
    return this.#run.before(index, this.id, this.#slot);
  }
}

/** The id of collection `name` in catalog `bytes`, or undefined when the catalog lacks it or this library cannot read it. */
function collectionIdIn(bytes: Uint8Array | undefined, name: string): CollectionId | undefined {
  if (!bytes) return undefined;
  try {
    return parseCatalog(bytes).collections[name]?.id;
  } catch {
    return undefined;
  }
}

/**
 * Turn kv's change feed into the changes of collection `name`.
 *
 * Which keys are the collection's depends on its id in the catalog. The feed
 * reads the id from a snapshot whose seq it knows, holds the events that
 * arrive meanwhile, and drops those the snapshot already reflects. It
 * follows the id from then on, since the catalog write that changes it is an
 * event too, and reads it again after a kv `gap`, which may have skipped such
 * a write.
 *
 * kv's event carries no byte of a value over 1 MiB (`putLarge`). The feed
 * reads the documents of such an event from a snapshot before it sends the
 * event on, and holds the events behind it meanwhile. The snapshot is that
 * of the event only while no later record has landed: otherwise the feed
 * cannot tell what the documents were then, and sends a gap.
 */
export function followCollection<T extends JsonDoc>(store: StoreCore, name: string, listener: (change: FeedEvent<T>) => void): () => void {
  const kv = store.db;
  let live = true;
  let held: ChangeEvent[] | undefined;
  let id: CollectionId | undefined;
  let prefix: Uint8Array | undefined;
  /** The catalog that gives `id`, for the index entries of the changes. */
  let catalog: Uint8Array | undefined;
  /** Events at or below this seq are reflected in what the feed already knows. */
  let through = 0;
  /** The last catalog read failed, so events may have been missed. */
  let stale = false;

  /** Every record at or below this seq reached the listener, as an event or behind a gap. A new feed owes none before it. */
  let shown = store.head;
  /** Settles once the read in flight has landed and replayed what it held. */
  let reading: Promise<void> | undefined;
  /** A throw in `read` still surfaces, as an unhandled rejection: `reading` only says it settled. */
  const track = (read: Promise<void>) => {
    reading = new Promise((settled) => void read.finally(settled));
  };
  /** A write of this collection waits for `reading` while the record at `seq` is behind it. */
  const behind = (of: string, seq: number) => (of === name && shown < seq ? reading : undefined);

  const emit = (change: FeedEvent<T>) => {
    if (!live) return;
    // The listener reads again, so it holds every record kv announced so far.
    if (change.kind === "gap") shown = store.head;
    try {
      listener(change);
    } catch (err) {
      console.error("docstore changes() listener threw", err);
    }
  };

  const follow = (next: CollectionId | undefined, bytes: Uint8Array | undefined) => {
    id = next;
    prefix = next === undefined ? undefined : rowPrefix(next);
    catalog = bytes;
  };

  const newRun = () => {
    const bytes = catalog;
    return new Run(() => store.collectionIn(bytes, name));
  };

  const append = (seq: number, ops: readonly ChangeOp[]) => {
    shown = seq;
    let changes: Change<T>[] = [];
    let run = newRun();
    /** Send the changes so far, then a gap. */
    const gap = () => {
      if (changes.length > 0) emit({ kind: "append", seq, changes });
      changes = [];
      run = newRun();
      emit({ kind: "gap" });
    };
    for (const op of ops) {
      switch (op.type) {
        case "putLarge":
          // `apply` loaded the documents of the collection it knew. A catalog this large, or a document of a
          // collection that this record's own catalog write bound, is read again by the listener.
          if (bytesEqual(op.key, CATALOG_KEY)) {
            gap();
            return resync();
          }
          if (prefix && hasPrefix(op.key, prefix)) gap();
          else if (prefix) run.entries.push(op);
          break;
        case "put":
        case "del":
          if (prefix && hasPrefix(op.key, prefix)) {
            const slot = op.type === "put" ? run.puts.push(op.value) - 1 : undefined;
            changes.push(new Change<T>(idOf(op.key, prefix.length), slot, run));
          } else if (bytesEqual(op.key, CATALOG_KEY)) {
            // Copied: the bytes are a view of a memtable chunk.
            const bytes = op.type === "put" ? op.value.slice() : undefined;
            const next = collectionIdIn(bytes, name);
            if (next === id) {
              catalog = bytes;
              run = newRun();
              continue;
            }
            follow(next, bytes);
            gap();
          } else if (prefix) {
            run.entries.push(op);
          }
          break;
        case "deleteRange": {
          const overCatalog = touches(op, CATALOG_KEY);
          // A clear, or another layer's delete. The op says which rows are gone only by their seqs, which the feed does not keep.
          if (overCatalog || (prefix && touches(op, prefix))) gap();
          // Where the collection is now, the next catalog read says.
          if (overCatalog) return resync();
          break;
        }
      }
    }
    if (changes.length > 0) emit({ kind: "append", seq, changes });
  };

  /**
   * Send on an event whose record put documents over 1 MiB, which it does not
   * carry. They are read from a snapshot taken now, in the turn the event
   * came in, and the events behind it are held until the read ends.
   */
  const load = (seq: number, ops: readonly ChangeOp[], keys: readonly Uint8Array[]) => {
    held = [];
    track(
      kv
        .view((snap) => (snap.seq === seq ? snap.getMany(keys) : undefined))
        .catch(() => undefined)
        .then((values) => {
          const after = held!;
          held = undefined;
          if (!values || values.includes(undefined)) {
            // A later record landed first, or the read failed: what the documents were at `seq` is not known.
            emit({ kind: "gap" });
            return resync(after);
          }
          let next = 0;
          const isRow = (op: ChangeOp): op is Extract<ChangeOp, { type: "putLarge" }> => op.type === "putLarge" && keys.includes(op.key);
          append(seq, ops.map((op) => (isRow(op) ? { type: "put", key: op.key, value: values[next++]! } : op)));
          for (const event of after) deliver(event);
        }),
    );
  };

  const apply = (event: ChangeEvent) => {
    switch (event.kind) {
      case "append": {
        if (event.seq <= through) return;
        through = event.seq;
        const rows = prefix && event.ops.flatMap((op) => (op.type === "putLarge" && hasPrefix(op.key, prefix!) ? [op.key] : []));
        return rows && rows.length > 0 ? load(event.seq, event.ops, rows) : append(event.seq, event.ops);
      }
      case "gap":
        if (event.through <= through) return;
        emit({ kind: "gap" });
        return resync();
      case "closed":
        emit({ kind: "closed", reason: event.reason });
        live = false;
        store.feeds.delete(behind);
        return;
    }
  };

  /**
   * Hold events, learn the id and seq from one snapshot, then replay what the
   * snapshot does not reflect. A read that fails leaves the feed stale: the
   * events it held are lost, so the next event reads again, and the listener
   * gets a gap once a read succeeds.
   */
  const resync = (first: ChangeEvent[] = []) => {
    held = first;
    track(
      kv
        .view(async (snap) => ({ seq: snap.seq, catalog: await snap.get(CATALOG_KEY) }))
        .then(
          (base) => {
            shown = through = base.seq;
            follow(collectionIdIn(base.catalog, name), base.catalog);
            if (stale) emit({ kind: "gap" });
            stale = false;
            return held!;
          },
          (err: unknown) => {
            follow(undefined, undefined);
            if (err instanceof ClosedError) return held!;
            console.error("docstore changes() could not read the catalog", err);
            stale = true;
            return held!.filter((event) => event.kind === "closed");
          },
        )
        .then((replay) => {
          held = undefined;
          for (const event of replay) deliver(event);
        }),
    );
  };

  /** A replayed gap starts another resync, and the events after it wait for that one. */
  const deliver = (event: ChangeEvent) => {
    if (!live) return;
    if (held) held.push(event);
    else if (stale && event.kind !== "closed") resync([event]);
    else apply(event);
  };

  const off = kv.changes(deliver);
  store.feeds.add(behind);
  resync();
  return () => {
    live = false;
    store.feeds.delete(behind);
    off();
  };
}
