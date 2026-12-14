import { CorruptDatabaseError, type Decode, type Entry, type Range, type ViewSnapshot } from "@opfs-lsm/kv";
import { readableTarget, type BoundCollection } from "./catalog.js";
import { decodeDoc, jsonBatch } from "./derive.js";
import { intAtLeast } from "./errors.js";
import { compareBytes, decodeEntries, encodeCursor, entryRowKey, idOf, keyId, parseId, scanPlan, withUtf8, type ScanPlan, type ScanTarget } from "./keys.js";
import type { Cursor, EntryPageOf, IdPage, IndexInfo, IndexQuery, JsonDoc, Page, QueryInput } from "./schema.js";

/** Reads of one collection from one kv snapshot. */
export interface CollectionSnapshot<T extends JsonDoc, Ix> {
  /**
   * The kv seq of the snapshot. Every `changes` event with a seq at or below
   * it is reflected in what the snapshot reads, and none with a larger seq is.
   */
  readonly seq: number;
  /**
   * The declared indexes this snapshot can read, by name. One that is
   * building, failed, or redefined by a newer schema is left out.
   */
  readonly indexes: ReadonlyMap<string, IndexInfo>;
  /** The stored document, or undefined. */
  get(id: string): Promise<T | undefined>;
  /** In the order of `ids`. */
  getMany(ids: readonly string[]): Promise<(T | undefined)[]>;
  /** See `Collection.query`. */
  query(q: IndexQuery<T, Ix>): Promise<Page<T>>;
  /** As `query`, without reading the documents. */
  queryIds(q: IndexQuery<T, Ix>): Promise<IdPage>;
  /** See `Collection.queryEntries`. */
  queryEntries<I extends (keyof Ix & string) | undefined = undefined>(
    q: IndexQuery<T, Ix> & { readonly index?: I | undefined },
  ): Promise<EntryPageOf<T, Ix, I>>;
  /** How many results `query` would return, from `offset` and stopping at `limit` if given. */
  count(q: IndexQuery<T, Ix>): Promise<number>;
}

/** `hits` holds one entry past the page iff another page follows: drop it and name the cursor. */
function trimPage<H>(hits: H[], keyOf: (hit: H) => Uint8Array, limit: number | undefined): { next?: Cursor } {
  if (limit === undefined || hits.length <= limit) return {};
  hits.length = limit;
  return { next: encodeCursor(keyOf(hits[limit - 1]!)) };
}

const nothing = () => undefined;

type Merge = readonly [ranges: ScanPlan["ranges"], repeats: boolean, reverse: boolean, offset: number, want: number | undefined];

/**
 * Hands `each` the entries of every range in the order of the bytes after
 * each range's `skip`, past `offset` and at most `want`, and returns how
 * many. Entries equal there are one document under two values: only the
 * first range's is handed over, the lowest going forward and the highest
 * going back. The iterators hold the snapshot's readers until the last one
 * is returned.
 */
async function merge(snap: ViewSnapshot, [ranges, repeats, reverse, offset, want]: Merge, each: (entry: Entry) => void): Promise<number> {
  const cap = want === undefined ? {} : { limit: offset + want };
  const iters = ranges.map(({ range }) => snap.range({ ...range, ...cap })[Symbol.asyncIterator]());
  const heads: (Entry | undefined)[] = [];
  const step = async (i: number) => {
    const r = await iters[i]!.next();
    heads[i] = r.done ? undefined : r.value;
  };
  const cmp = (a: Entry, i: number, b: Entry, j: number) => compareBytes(a.key, b.key, ranges[i]!.skip, ranges[j]!.skip);
  let taken = 0;
  try {
    await Promise.all(iters.map((_, i) => step(i)));
    for (let seen = 0; ; ) {
      let pick = -1;
      heads.forEach((h, i) => {
        if (h && (pick < 0 || (reverse ? cmp(h, i, heads[pick]!, pick) >= 0 : cmp(h, i, heads[pick]!, pick) < 0))) pick = i;
      });
      if (pick < 0) break;
      const head = heads[pick]!;
      if (seen++ >= offset) {
        each(head);
        if (++taken === want) break;
      }
      // Only a repeat makes other heads move with the pick.
      if (repeats) await Promise.all(heads.map((h, i) => h && cmp(h, i, head, pick) === 0 && step(i)));
      else await step(pick);
    }
  } finally {
    await Promise.all(iters.map((it) => it.return!()));
  }
  return taken;
}

/** The entries of a merge, each with `value` of its bytes. */
async function mergeEntries<V>(snap: ViewSnapshot, plan: Merge, value: Decode<V>): Promise<{ key: Uint8Array; value: V }[]> {
  const out: { key: Uint8Array; value: V }[] = [];
  await merge(snap, plan, (entry) => out.push({ key: entry.key, value: value(entry.value) }));
  return out;
}

/** What a read plans: its target, the page size, and either the one range to scan or the ranges to merge. */
type Scan = readonly [
  ranges: ScanPlan["ranges"],
  repeats: boolean,
  reverse: boolean,
  offset: number,
  want: number | undefined,
  target: ScanTarget,
  limit: number | undefined,
  range: Range | undefined,
];

/** The entries of the query, each with `value` of its bytes. */
function scan<V>(snap: ViewSnapshot, plan: Scan, value: Decode<V>): Promise<{ key: Uint8Array; value: V }[]> {
  return plan[7] ? snap.rangeValues(plan[7], value) : mergeEntries(snap, plan as unknown as Merge, value);
}

/** `peek` extra entries tell whether another page follows. `range` is the query's one range, when it has one. */
function planOf(coll: BoundCollection, q: QueryInput, peek: number): Scan {
  const limit = q.limit === undefined ? undefined : intAtLeast(q.limit, 1, "limit");
  const target = q.index === undefined ? coll.rows : readableTarget(coll, q.index);
  const offset = q.offset === undefined ? 0 : intAtLeast(q.offset, 0, "offset");
  const { ranges, repeats } = scanPlan(target, q);
  const want = limit && limit + peek;
  const range: Range | undefined = ranges.length === 1 ? { ...ranges[0]!.range, ...(want && { limit: want }), ...(offset && { offset }) } : undefined;
  return [ranges, repeats, q.reverse === true, offset, want, target, limit, range];
}

function present<T>(coll: BoundCollection, doc: unknown): T {
  if (!doc) throw new CorruptDatabaseError(`missing doc in "${coll.name}"`);
  return doc as T;
}

/**
 * The one implementation of every read. `coll` comes from the catalog that
 * `snap` holds, so its prefixes and readable indexes match the data for good:
 * no later `clear` or schema change reaches them.
 */
export class SnapshotReader<T extends JsonDoc, Ix> implements CollectionSnapshot<T, Ix> {
  readonly seq: number;

  constructor(
    private readonly snap: ViewSnapshot,
    private readonly coll: BoundCollection,
  ) {
    this.seq = snap.seq;
  }

  get indexes(): ReadonlyMap<string, IndexInfo> {
    return this.coll.ready;
  }

  async get(id: string): Promise<T | undefined> {
    return (await this.getMany([id]))[0];
  }

  /** One kv read for every row. A batch would only add a copy to the read of one. */
  async getMany(ids: readonly string[]): Promise<(T | undefined)[]> {
    const keys = ids.map((id) => withUtf8(this.coll.rows.prefix, parseId(id)));
    if (keys.length === 1) return (await this.snap.getMany(keys, decodeDoc)) as unknown as (T | undefined)[];
    const [add, done] = jsonBatch();
    return (await this.snap.getMany(keys, add)).map(done()) as unknown as (T | undefined)[];
  }

  async query(q: IndexQuery<T, Ix>): Promise<Page<T>> {
    const plan = planOf(this.coll, q as QueryInput, 1);
    const [, , , , , target, limit, range] = plan;
    // The entry past `limit` only says a next page exists, so its document is not read or parsed.
    let left = limit ?? Infinity;
    const [add, done] = jsonBatch();
    let slots: (number | undefined)[];
    let next: { next?: Cursor };
    if (target.kind === "rows") {
      const page = await this.snap.rangeValues(range!, (bytes) => (left-- > 0 ? add(bytes) : undefined));
      next = trimPage(page, (h) => h.key, limit);
      const doc = done();
      return { docs: page.map((h) => doc(h.value) as unknown as T), ...next };
    }
    const rowOf = (h: Entry) => entryRowKey(target, h.key, h.value);
    if (!range) {
      const page = await mergeEntries(this.snap, plan as unknown as Merge, (bytes) => bytes);
      next = trimPage(page, (h) => h.key, limit);
      slots = await this.snap.getMany(page.map(rowOf), add);
    } else {
      const hits = await this.snap.rangeJoin(range, (h) => (left-- > 0 ? rowOf(h) : undefined), add);
      next = trimPage(hits, (h) => h.entry.key, limit);
      slots = hits.map((h) => h.joined);
    }
    const doc = done();
    return { docs: slots.map((slot) => present<T>(this.coll, doc(slot))), ...next };
  }

  async queryIds(q: IndexQuery<T, Ix>): Promise<IdPage> {
    const plan = planOf(this.coll, q as QueryInput, 1);
    const [, , , , , target, limit] = plan;
    const unique = target.kind !== "rows" && target.unique;
    const page = await scan(this.snap, plan, unique ? idOf : nothing);
    const next = trimPage(page, (h) => h.key, limit);
    return { ids: page.map((h) => (unique ? (h.value as string) : keyId(target, h.key))), ...next };
  }

  async queryEntries<I extends (keyof Ix & string) | undefined = undefined>(
    q: IndexQuery<T, Ix> & { readonly index?: I | undefined },
  ): Promise<EntryPageOf<T, Ix, I>> {
    const plan = planOf(this.coll, q as QueryInput, 1);
    const [, , , , , target, limit, range] = plan;
    // As in `query`, the entry past `limit` is not decoded.
    let left = limit ?? Infinity;
    const fields = target.kind !== "rows" && target.include ? jsonBatch<Record<string, unknown>>() : undefined;
    // Included fields are parsed in a batch, a unique entry holds its id, and any other entry has no value to read.
    const decode: Decode<unknown> = fields ? fields[0] : target.kind !== "rows" && target.unique ? idOf : nothing;
    const page = await scan(this.snap, plan, (bytes) => (left-- > 0 ? decode(bytes) : undefined));
    const next = trimPage(page, (h) => h.key, limit);
    if (fields) {
      const value = fields[1]();
      for (const h of page) h.value = value(h.value as number | undefined);
    }
    // One range shares its `eq` values. A merge holds entries of several combinations, each decoded whole.
    const entries = decodeEntries(target, page, range ? ((q as QueryInput).eq?.length ?? 0) : 0);
    return { entries, ...next } as EntryPageOf<T, Ix, I>;
  }

  async count(q: IndexQuery<T, Ix>): Promise<number> {
    const plan = planOf(this.coll, q as QueryInput, 0);
    const [ranges, repeats, , offset, , , limit, range] = plan;
    if (range) return this.snap.count(range);
    if (repeats) return merge(this.snap, plan as unknown as Merge, () => {});
    // Each range counts at most what the page can hold, and the ranges share no document.
    const cap = limit === undefined ? {} : { limit: offset + limit };
    const counts = await Promise.all(ranges.map((r) => this.snap.count({ ...r.range, ...cap })));
    const left = Math.max(0, counts.reduce((a, b) => a + b, 0) - offset);
    return limit === undefined ? left : Math.min(left, limit);
  }
}

