/*
 * `watch` and `watchCount`: a result that follows the collection's changes.
 */
import { ClosedError } from "@opfs-lsm/kv";
import type { CollectionChange, DocChange } from "./changes.js";
import { entryInRanges, keyOnly, type ReadPlan } from "./plan.js";
import type { Source } from "./query.js";
import { readCount, readDocs, type Compiled, type Reads } from "./run.js";
import type { JsonDoc } from "./schema.js";
import type { Matcher } from "./where.js";

type Change = DocChange<JsonDoc>;
type OnError = ((err: unknown) => void) | undefined;

function call(callback: () => void): void {
  try {
    callback();
  } catch (err) {
    console.error("docstore watch: a callback threw", err);
  }
}

/** What one kind of watcher does with a result and with the changes after it. */
type Follower<R> = {
  read(snap: Reads): Promise<R>;
  /** Keep a result that was read, and hand it to the callback unless it holds it. */
  settle(result: R): void;
  /** Take the changes of one record, each newer than the result. False when only a read can tell what they did to it. */
  apply(changes: readonly Change[]): boolean;
};

/**
 * The life of one watcher. It listens before its first read, and a result
 * keeps the seq of its snapshot, so no change falls between a read and the
 * changes tested against it. A change that may alter the result makes the
 * watcher read again, once per microtask batch. While a read is in flight,
 * events are held, then tested against the new result: writes faster than
 * reads become one more read, not a queue of them.
 */
function watcher<R>(source: Source, follower: Follower<R>, error: OnError, count?: boolean): () => void {
  let on = true;
  let off = () => {};
  /** The seq of the snapshot the result was read from. */
  let seq = 0;
  /** Only a read can tell the result, as before the first one. */
  let stale = true;
  let held: Exclude<CollectionChange<JsonDoc>, { kind: "closed" }>[] | undefined;

  const end = (err?: unknown) => {
    if (!on) return;
    on = false;
    off();
    if (err === undefined) return;
    if (error) call(() => error(err));
    else if (!(err instanceof ClosedError)) console.error("docstore watch: ended with no error callback", err);
  };

  const take = (event: NonNullable<typeof held>[number]) => {
    // A read is due, and its snapshot holds this event. Or a callback stopped the watch while events were still held.
    if (stale || !on) return;
    if (event.kind === "gap") stale = true;
    else if (event.seq > seq) {
      try {
        stale = !follower.apply(event.changes);
      } catch {
        // The catalog moved under a change, or its document cannot be read: a read says, and ends the watch if it fails too.
        stale = true;
      }
    }
  };

  /** One read per microtask batch: a second call finds the result fresh, or the read in flight. */
  const schedule = () => queueMicrotask(() => void read());

  const read = async () => {
    if (!on || !stale) return;
    stale = false;
    held = [];
    try {
      // A count waits for the reads in flight, and a watch stopped meanwhile leaves it with no read.
      const found = await source.view(async (snap) => on && { seq: snap.seq, result: await follower.read(snap) }, count);
      if (!on || !found) return;
      seq = found.seq;
      follower.settle(found.result);
    } catch (err) {
      return end(err);
    }
    const events = held;
    held = undefined;
    for (const event of events) take(event);
    if (stale) schedule();
  };

  try {
    off = source.follow((event) => {
      if (event.kind === "closed") end(new ClosedError(event.reason === "destroyed" ? "database was destroyed" : "database is closed"));
      else if (held) held.push(event);
      else {
        take(event);
        if (stale) schedule();
      }
    });
    schedule();
  } catch (err) {
    // kv is closed. Not from this call: `error` is never called before `watch` returns.
    queueMicrotask(() => end(err));
  }
  return () => end();
}

/** Whether the document had an entry in the plan's ranges before the change. True when the change cannot tell. */
function wasInRanges({ index, ranges }: Extract<ReadPlan, { kind: "ranges" }>, change: Change): boolean {
  if (!keyOnly(index?.info)) return true;
  return change.before(index!.name as never).some((entry) => entryInRanges(ranges, entry.values));
}

/** Whether two JSON values are equal, whatever the order of their keys. */
function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every((k) => Object.hasOwn(b, k) && sameJson((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]));
}

export function watchDocs(source: Source, q: Compiled, next: (docs: JsonDoc[]) => void, error: OnError): () => void {
  const { plan, matches } = q;
  /** The documents the callback holds, in order and by id. */
  let told: JsonDoc[] | undefined;
  let byId = new Map<string, JsonDoc>();
  return watcher(
    source,
    {
      read: (snap) => readDocs(snap, q),
      settle(docs) {
        // A document equal to the one the callback holds is handed out as that object, so a keyed list redraws only the rows that changed.
        const rows = docs.map((doc) => {
          const old = byId.get(doc.id);
          return old !== undefined && sameJson(old, doc) ? old : doc;
        });
        byId = new Map(rows.map((row) => [row.id, row]));
        if (told?.length === rows.length && rows.every((row, i) => row === told![i])) return;
        told = rows;
        call(() => next(rows));
      },
      apply: (changes) =>
        !changes.some((change) => {
          if (plan.kind !== "ranges") return plan.kind === "ids" && plan.ids.includes(change.id);
          if (change.doc !== undefined && matches(change.doc)) return true;
          // A result that starts at the first match holds every match up to its end, so a document outside it that stops
          // matching leaves it as it is. Past an offset, a document that leaves the matches before the result shifts it.
          return q.spec.offset ? wasInRanges(plan, change) : byId.has(change.id);
        }),
    },
    error,
  );
}

export function watchCount(source: Source, plan: ReadPlan, matches: Matcher, next: (n: number) => void, error: OnError): () => void {
  let n = 0;
  let told: number | undefined;
  const tell = () => {
    if (n === told) return;
    told = n;
    call(() => next(n));
  };
  // On an exact plan over a sorted index whose entries are their key, a document is counted iff its one entry lies in
  // the ranges, and a change says the entry before it: the count moves with no read.
  const patch = plan.kind === "ranges" && plan.exact && plan.index?.info.kind === "sorted" && keyOnly(plan.index.info);
  return watcher(
    source,
    {
      read: (snap) => readCount(snap, plan, matches),
      settle(count) {
        n = count;
        tell();
      },
      apply(changes) {
        if (plan.kind !== "ranges") return plan.kind === "none" || !changes.some((change) => plan.ids.includes(change.id));
        // A change can move the count when its document passes the `where` now, or was in the ranges before.
        if (!patch) return !changes.some((change) => (change.doc !== undefined && matches(change.doc)) || wasInRanges(plan, change));
        // A record that writes one document twice says the entry before it of neither write.
        if (changes.length > 1 && new Set(changes.map((change) => change.id)).size < changes.length) return false;
        for (const change of changes) {
          if (change.doc !== undefined && matches(change.doc)) n++;
          if (wasInRanges(plan, change)) n--;
        }
        tell();
        return true;
      },
    },
    error,
    true,
  );
}
