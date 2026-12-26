/*
 * `watch` and `watchCount`: a result that follows the collection's changes.
 */
import { ClosedError } from "@opfs-lsm/kv";
import { BEFORE, type Change, type FeedEvent } from "./changes.js";
import { sameJson } from "./derive.js";
import { closedError } from "./errors.js";
import { entryInRanges, type Ranges, type ReadPlan } from "./plan.js";
import type { Source } from "./query.js";
import { readCount, readDocs, type Compiled, type Reads } from "./run.js";
import { keyOnly, type JsonDoc } from "./schema.js";
import type { Matcher } from "./where.js";

type OnError = ((err: unknown) => void) | undefined;

function call(callback: () => void): void {
  try {
    callback();
  } catch (err) {
    console.error("docstore watch", err);
  }
}

/**
 * The life of one watcher. It listens before its first read, and a result
 * keeps the seq of its snapshot, so no change falls between a read and the
 * changes tested against it. A change that may alter the result makes the
 * watcher read again, once per microtask batch. While a read is in flight,
 * events are held, then tested against the new result: writes faster than
 * reads become one more read, not a queue of them.
 *
 * A newer schema in another tab can drop or redefine an index between two
 * reads, so a read plans again when its snapshot has other indexes.
 *
 * `apply` brings the result past the changes of one record, with the plan of
 * the last read. False when only a read can tell the result after them.
 */
function watcher<P, R>(
  [, view, follow]: Source,
  planOver: (indexes: Reads["indexes"]) => P,
  readResult: (snap: Reads, plan: P) => Promise<R>,
  settle: (result: R) => void,
  apply: (changes: readonly Change[], plan: P) => boolean,
  error: OnError,
  afterReads?: boolean,
): () => void {
  let on = true;
  let off = () => {};
  /** The plan, and the indexes it was made over: the same map in every snapshot until the catalog changes. */
  let planned: readonly [Reads["indexes"], P] | undefined;
  /** The seq of the snapshot the result was read from. */
  let seq = 0;
  /** Only a read can tell the result, as before the first one. */
  let stale = true;
  let held: Exclude<FeedEvent, { kind: "closed" }>[] | undefined;

  const end = (err?: unknown) => {
    if (!on) return;
    on = false;
    off();
    if (err === undefined) return;
    if (error) call(() => error(err));
    else if (!(err instanceof ClosedError)) console.error("docstore watch", err);
  };

  const take = (event: NonNullable<typeof held>[number]) => {
    // A read is due, and its snapshot holds this event. Or a callback stopped the watch while events were still held.
    if (stale || !on) return;
    if (event.kind === "gap") stale = true;
    else if (event.seq > seq) {
      try {
        stale = !apply(event.changes, planned![1]);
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
      const found = await view(async (snap) => {
        if (!on) return undefined;
        const { indexes } = snap;
        if (planned?.[0] !== indexes) planned = [indexes, planOver(indexes)];
        return [snap.seq, await readResult(snap, planned![1])] as const;
      }, afterReads);
      if (!on || !found) return;
      seq = found[0];
      settle(found[1]);
    } catch (err) {
      return end(err);
    }
    const events = held;
    held = undefined;
    for (const event of events) take(event);
    if (stale) schedule();
  };

  try {
    off = follow((event) => {
      if (event.kind === "closed") end(closedError(event.reason));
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
function wasInRanges(plan: Ranges, change: Change): boolean {
  const { index } = plan;
  if (!keyOnly(index?.[1])) return true;
  return change[BEFORE](index![0]).some((entry) => entryInRanges(plan, entry.values));
}

export function watchDocs(source: Source, compile: (indexes: Reads["indexes"]) => Compiled, next: (docs: JsonDoc[]) => void, error: OnError): () => void {
  /** The documents the callback holds, in order and by id. */
  let told: JsonDoc[] | undefined;
  let byId = new Map<string, JsonDoc>();
  return watcher(
    source,
    compile,
    readDocs,
    (docs) => {
      // A document equal to the one the callback holds is handed out as that object, so a keyed list redraws only the rows that changed.
      const rows = docs.map((doc) => {
        const old = byId.get(doc.id);
        return old !== undefined && sameJson(old, doc) ? old : doc;
      });
      if (told?.length === rows.length && rows.every((row, i) => row === told![i])) return;
      told = rows;
      byId = new Map(rows.map((row) => [row.id, row]));
      call(() => next(rows));
    },
    (changes, [spec, plan, matches]) =>
      !changes.some((change) => {
        if (!plan || plan.kind === "ids") return !!plan && plan.ids.includes(change.id);
        if (!change.deleted && matches(change.doc)) return true;
        // A result that starts at the first match holds every match up to its end, so a document outside it that stops
        // matching leaves it as it is. Past an offset, a document that leaves the matches before the result shifts it.
        return spec.offset ? wasInRanges(plan, change) : byId.has(change.id);
      }),
    error,
  );
}

export function watchCount(source: Source, planOver: (indexes: Reads["indexes"]) => ReadPlan, matches: Matcher, next: (n: number) => void, error: OnError): () => void {
  let n = 0;
  let told: number | undefined;
  const tell = () => {
    if (n === told) return;
    told = n;
    call(() => next(n));
  };
  const hits = (c: Change) => !c.deleted && matches(c.doc);
  return watcher(
    source,
    planOver,
    (snap, plan) => readCount(snap, plan, matches),
    (count) => {
      n = count;
      tell();
    },
    (changes, plan) => {
      if (!plan || plan.kind === "ids") return !plan || !changes.some((change) => plan.ids.includes(change.id));
      // On an exact plan over a sorted index whose entries are their key, a document is counted iff its one entry lies in
      // the ranges, and a change says the entry before it: the count moves with no read.
      const patch = plan.exact && plan.index?.[1].kind === "sorted" && keyOnly(plan.index[1]);
      // A change can move the count when its document passes the `where` now, or was in the ranges before.
      if (!patch) return !changes.some((change) => hits(change) || wasInRanges(plan, change));
      // A record that writes one document twice says the entry before it of neither write.
      if (changes.length > 1 && new Set(changes.map((change) => change.id)).size < changes.length) return false;
      for (const change of changes) {
        if (hits(change)) n++;
        if (wasInRanges(plan, change)) n--;
      }
      tell();
      return true;
    },
    error,
    true,
  );
}
