/*
 * One run of one query against one snapshot. No state survives a run.
 */
import { MAX_RANGES } from "./keys.js";
import { queryable, rangesOf, type Ranges, type ReadPlan } from "./plan.js";
import type { Cursor, EntryPage, IdPage, IndexInfo, JsonDoc, Page, QueryInput, Scalar } from "./schema.js";
import type { Matcher, QuerySpec } from "./where.js";

/** A query ready to run against snapshots with the indexes it was planned over. */
export type Compiled = readonly [
  spec: QuerySpec,
  plan: ReadPlan,
  /** The whole `where`, which an exact plan makes true for every document it reads. */
  matches: Matcher,
  compare: (a: unknown, b: unknown) => number,
];

/** What a run reads of a collection snapshot. */
export type Reads = {
  readonly seq: number;
  /** The indexes the snapshot can read. A run takes a plan over these: any other index makes it throw. */
  readonly indexes: ReadonlyMap<string, IndexInfo>;
  get(id: string): Promise<JsonDoc | undefined>;
  getMany(ids: readonly string[]): Promise<(JsonDoc | undefined)[]>;
  query(q: QueryInput): Promise<Page<JsonDoc>>;
  queryIds(q: QueryInput): Promise<IdPage>;
  queryEntries(q: QueryInput): Promise<EntryPage>;
  count(q: QueryInput): Promise<number>;
};

/** The most documents one page of a filtered read holds. */
export const LAST_PAGE = 4096;

const matching = (docs: readonly (JsonDoc | undefined)[], matches: Matcher) => docs.filter((d): d is JsonDoc => d !== undefined && matches(d));

/**
 * The plan a run takes and its index queries. An open field costs one seek
 * per value it has in the snapshot. When the combinations of every field's
 * values pass MAX_RANGES, or a value is too long for a query, the run takes
 * `plan.or`.
 */
async function resolve(snap: Reads, plan: Ranges): Promise<readonly [Ranges, QueryInput[]]> {
  const { index, eq: planEq, or } = plan;
  const eq: Scalar[][] = [];
  let n = planEq.reduce((product, slot) => product * (slot?.length ?? 1), 1);
  for (const slot of planEq) {
    // Only the values of an open field are added to.
    const values = (slot ?? []) as Scalar[];
    // The least value of the field after the last one found, under the values of the fields before it.
    for (let q: QueryInput = { index: index![0], eq, limit: 1 }; !slot; q = { ...q, gt: values.at(-1) }) {
      const [entry] = (await snap.queryEntries(q)).entries;
      if (!entry) break;
      const v = entry.values[eq.length]!;
      if (!queryable(v) || n * values.push(v) > MAX_RANGES) return [or!, rangesOf(or!)];
    }
    if (!slot) n *= values.length;
    eq.push(values);
  }
  return [plan, rangesOf(plan, eq)];
}

/** The documents of the query, in its order, from `offset` and up to `limit`. */
export async function readDocs(snap: Reads, [spec, plan, matches, compare]: Compiled): Promise<JsonDoc[]> {
  const { limit, offset = 0 } = spec;
  if (!plan) return [];
  // A query with a limit of 0 has no plan.
  const end = limit && offset + limit;
  let ids = plan.kind === "ids" ? plan.ids : undefined;
  let docs: JsonDoc[] = [];
  if (plan.kind === "ranges") {
    const [run, ranges] = await resolve(snap, plan);
    const { ordered, exact } = run;
    let { or } = run;
    if (exact && ordered) return window(snap, ranges, offset, limit);
    // A read in order stops at the window's end, so it reads in pages. The first holds four windows: while the
    // documents are not in memory, a second page costs more than they do.
    let size = ordered && end ? Math.min(4 * end, LAST_PAGE) : undefined;
    let seen = 0;
    scan: for (const range of ranges) {
      let after: Cursor | undefined;
      do {
        if (size && seen) {
          // What is left to read if the rest passes as often as what was read, and half as much again: a page a
          // little short of matches would cost one more.
          const left = Math.ceil((1.5 * (end! - docs.length) * seen) / (docs.length || 1));
          // `or` may hold fewer documents than that. Then they are read whole, and sorted.
          const found = or && (await snap.queryIds({ ...rangesOf(or)[0]!, limit: left }));
          or = undefined;
          if (found && found.next === undefined) {
            ids = found.ids;
            break scan;
          }
          size = Math.min(left, LAST_PAGE);
        }
        const page = await snap.query({ ...range, limit: size, after });
        for (const doc of page.docs) if ((exact || matches(doc)) && docs.push(doc) === end && ordered) return docs.slice(offset);
        seen += page.docs.length;
        after = page.next;
      } while (after !== undefined);
    }
    if (ordered && !ids) return docs.slice(offset);
  }
  if (ids) docs = matching(await snap.getMany(ids), matches);
  return docs.sort(compare).slice(offset, end);
}

/** How many documents pass the `where` of the plan. An exact plan counts index entries and reads no document. */
export async function readCount(snap: Reads, plan: ReadPlan, matches: Matcher): Promise<number> {
  if (!plan) return 0;
  if (plan.kind === "ids") return matching(await snap.getMany(plan.ids), matches).length;
  const [{ exact }, ranges] = await resolve(snap, plan);
  let n = 0;
  for (const range of ranges) {
    if (exact) n += await snap.count(range);
    else {
      let after: Cursor | undefined;
      do {
        const page = await snap.query({ ...range, limit: LAST_PAGE, after });
        n += matching(page.docs, matches).length;
        after = page.next;
      } while (after !== undefined);
    }
  }
  return n;
}

/** The documents at `offset` and after in the ranges read one after the other, up to `limit`. The entries before `offset` are passed over without their documents. */
async function window(snap: Reads, ranges: readonly QueryInput[], offset: number, limit: number | undefined): Promise<JsonDoc[]> {
  let out: JsonDoc[] = [];
  let skip = offset;
  for (let i = 0; i < ranges.length; i++) {
    const range = ranges[i]!;
    // The last range passes over its entries in the read itself. An earlier one may lie whole before `offset`.
    if (skip && i < ranges.length - 1) {
      const n = await snap.count({ ...range, limit: skip + 1 });
      if (n <= skip) {
        skip -= n;
        continue;
      }
    }
    const { docs } = await snap.query({ ...range, offset: skip, limit: limit && limit - out.length });
    skip = 0;
    out = out.length === 0 ? docs : out.concat(docs);
    if (out.length === limit) break;
  }
  return out;
}
