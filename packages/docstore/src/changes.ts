import { ClosedError, type ChangeEvent, type ChangeOp } from "@opfs-lsm/kv";
import { declaredIndex, type BoundCollection } from "./catalog.js";
import { decodeDocs, indexEntries, type StoredDoc } from "./derive.js";
import {
  CATALOG_KEY,
  bytesEqual,
  compareBytes,
  decodeEntries,
  hasPrefix,
  idOf,
  keyId,
  keyString,
  touches,
  utf8Bytes,
} from "./keys.js";
import type { IndexEntry, JsonDoc } from "./schema.js";
import type { StoreCore } from "./store.js";

/** Why kv closed: "close" for the kv handle's `close()`, "destroyed" when its database was removed. */
export type ClosedReason = Extract<ChangeEvent, { kind: "closed" }>["reason"];

/** The documents of an event are parsed together on the first access to any `doc`, so a listener that only needs `id` pays no JSON.parse. `deleted` tells a delete from a put without parsing. */
export type DocChange<T extends JsonDoc> =
  | {
      readonly id: string;
      readonly deleted: false;
      /** The stored form after the change. */
      readonly doc: T;
    }
  | { readonly id: string; readonly deleted: true; readonly doc: undefined };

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
type EntryOps = Map<string, readonly [removed: Uint8Array[], added: Uint8Array[]]>;

type Run = readonly [
  /** The prefix of the collection's rows. */
  prefix: Uint8Array,
  puts: Uint8Array[],
  /** The record's other puts and dels: grouped by index prefix on demand. */
  entries: Exclude<ChangeOp, { readonly type: "deleteRange" }>[],
  doc: (slot: number) => StoredDoc,
  before: (index: string, id: string, slot: number | undefined) => IndexEntry[],
];

/**
 * The ops of one kv record that one catalog describes: the rows, parsed
 * together on the first access to any document, since a listener reads every
 * document of an event or none, and the collection's index entries, grouped
 * by index on the first `before` that asks for one. None without a collection.
 */
function createRun(coll: BoundCollection | undefined): Run | undefined {
  if (!coll) return undefined;
  const puts: Uint8Array[] = [];
  const entries: Exclude<ChangeOp, { readonly type: "deleteRange" }>[] = [];
  let docs: (StoredDoc | undefined)[] | undefined;
  const byIndex = new Map<string, EntryOps>();
  const doc = (slot: number): StoredDoc => (docs ??= decodeDocs(puts))[slot]!;

  const before = (index: string, id: string, slot: number | undefined): IndexEntry[] => {
    // A building index is written like a ready one, so before reads it too.
    const ix = declaredIndex(coll, index);
    let ops = byIndex.get(index);
    if (!ops) {
      ops = new Map();
      for (const op of entries) {
        if (!hasPrefix(op.key, ix.target.prefix)) continue;
        const oid = keyId(ix.target, op.key);
        let mine = ops.get(oid);
        if (!mine) ops.set(oid, (mine = [[], []]));
        mine[op.type === "del" ? 0 : 1].push(op.key);
      }
      byIndex.set(index, ops);
    }
    const mine = ops.get(id);
    const keys = mine ? mine[0].slice() : [];
    if (slot !== undefined) {
      const now = indexEntries(ix, utf8Bytes(id), doc(slot));
      const added = new Set(mine?.[1].map(keyString));
      if (Array.isArray(now)) for (const e of now) if (!added.has(keyString(e.key))) keys.push(e.key);
    }
    keys.sort(compareBytes);
    return decodeEntries(ix.target, keys.map((key) => ({ key, value: undefined })), 0);
  };

  return [coll.rows.prefix, puts, entries, doc, before];
}

/** Names what a change tells live queries only. A copy of the change, such as `postMessage` makes, and a comparison leave it out. */
export const BEFORE: unique symbol = Symbol();

export type Change<T extends JsonDoc = JsonDoc> = DocChange<T> & {
  /**
   * The entries the document had in `index` before the change, in index
   * order, as `queryEntries` gives them: none when it did not exist or was
   * not in the index. They come from the index entries the write removed and
   * added, and from `doc` for an index the write left alone, so nothing is
   * read. `index` is a sorted or multi index that is not unique and includes
   * no field.
   */
  readonly [BEFORE]: (index: string) => IndexEntry[];
};

/** `slot` is the change's place in the run's rows, or undefined for a delete. */
function createChange<T extends JsonDoc>(id: string, slot: number | undefined, [, , , doc, before]: Run): Change<T> {
  const change: DocChange<T> =
    slot === undefined
      ? { id, deleted: true, doc: undefined }
      : {
          id,
          deleted: false,
          get doc() {
            return doc(slot) as unknown as T;
          },
        };
  // Not enumerable, which is what hides it from copies and comparisons.
  return Object.defineProperty(change, BEFORE, { value: (index: string) => before(index, id, slot) }) as Change<T>;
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
  const [kv, head, feeds, , , collectionIn] = store;
  let live = true;
  let held: ChangeEvent[] | undefined;
  /** The collection in the catalog as of the events sent, or undefined while that catalog lacks it. */
  let coll: BoundCollection | undefined;
  /** Events at or below this seq are reflected in what the feed already knows. */
  let through = 0;
  /** The last catalog read failed, so events may have been missed. */
  let stale = false;

  /** Every record at or below this seq reached the listener, as an event or behind a gap. A new feed owes none before it. */
  let shown = head();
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
    if (change.kind === "gap") shown = head();
    try {
      listener(change);
    } catch (err) {
      console.error("docstore changes", err);
    }
  };

  /** The collection in catalog `bytes`, or undefined when the catalog lacks it or this library cannot read it. */
  const locate = (bytes: Uint8Array | undefined) => {
    try {
      return bytes && collectionIn(bytes, name);
    } catch {
      return undefined;
    }
  };

  const append = (seq: number, ops: readonly ChangeOp[]) => {
    shown = seq;
    let changes: Change<T>[] = [];
    let run = createRun(coll);
    /** Send the changes so far, then a gap. */
    const gap = () => {
      if (changes.length > 0) emit({ kind: "append", seq, changes });
      changes = [];
      run = createRun(coll);
      emit({ kind: "gap" });
    };
    for (const op of ops) {
      if (op.type === "deleteRange") {
        const overCatalog = touches(op, CATALOG_KEY);
        // A clear, or another layer's delete. The op says which rows are gone only by their seqs, which the feed does not keep.
        if (overCatalog || (run && touches(op, run[0]))) gap();
        // Where the collection is now, the next catalog read says.
        if (overCatalog) return resync();
      } else if (run && hasPrefix(op.key, run[0])) {
        if (op.type === "putLarge") gap();
        else {
          const slot = op.type === "put" ? run[1].push(op.value) - 1 : undefined;
          changes.push(createChange<T>(idOf(op.key, run[0].length), slot, run));
        }
      } else if (bytesEqual(op.key, CATALOG_KEY)) {
        if (op.type === "putLarge") {
          gap();
          return resync();
        }
        const id = coll?.id;
        coll = locate(op.type === "put" ? op.value : undefined);
        if (coll?.id === id) run = createRun(coll);
        else gap();
      } else if (run) {
        run[2].push(op);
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
        const prefix = coll?.rows.prefix;
        const rows = prefix ? event.ops.flatMap((op) => (op.type === "putLarge" && hasPrefix(op.key, prefix) ? [op.key] : [])) : [];
        return rows.length > 0 ? load(event.seq, event.ops, rows) : append(event.seq, event.ops);
      }
      case "gap":
        if (event.through <= through) return;
        emit({ kind: "gap" });
        return resync();
      case "closed":
        emit({ kind: "closed", reason: event.reason });
        live = false;
        feeds.delete(behind);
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
        .view(async (snap) => [snap.seq, await snap.get(CATALOG_KEY)] as const)
        .then(
          ([seq, cat]) => {
            shown = through = seq;
            coll = locate(cat);
            if (stale) emit({ kind: "gap" });
            stale = false;
            return held!;
          },
          (err: unknown) => {
            coll = undefined;
            if (err instanceof ClosedError) return held!;
            console.error("docstore catalog", err);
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
  feeds.add(behind);
  resync();
  return () => {
    live = false;
    feeds.delete(behind);
    off();
  };
}
