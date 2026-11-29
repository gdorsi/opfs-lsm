/*
 * One run of one query against one snapshot. No state survives a run.
 */
import type { ReadPlan } from "./plan.js";
import type { JsonDoc, Page, QueryInput } from "./schema.js";
import type { Matcher, QuerySpec } from "./where.js";

/** A query ready to run: what its description gives once. */
export type Compiled = {
  readonly spec: QuerySpec;
  readonly plan: ReadPlan;
  /** The whole `where`, which an exact plan makes true for every document it reads. */
  readonly matches: Matcher;
  readonly compare: (a: unknown, b: unknown) => number;
};

/** What a run reads of a collection snapshot. */
export type Reads = {
  readonly seq: number;
  getMany(ids: readonly string[]): Promise<(JsonDoc | undefined)[]>;
  query(q: QueryInput): Promise<Page<JsonDoc>>;
  count(q: QueryInput): Promise<number>;
};

/** A filtered read takes pages of this size, doubling up to LAST_PAGE while few documents pass. */
const FIRST_PAGE = 32;
const LAST_PAGE = 4096;

const present = (docs: readonly (JsonDoc | undefined)[], matches: Matcher) => docs.filter((d): d is JsonDoc => d !== undefined && matches(d));

/** The documents of the query, in its order, from `offset` and up to `limit`. */
export async function readDocs(snap: Reads, { spec, plan, matches, compare }: Compiled): Promise<JsonDoc[]> {
  const { offset = 0, limit } = spec;
  const end = limit === undefined ? undefined : offset + limit;
  if (plan.kind === "none") return [];
  let docs: JsonDoc[];
  if (plan.kind === "ids") docs = present(await snap.getMany(plan.ids), matches);
  else {
    const { ranges, exact, ordered } = plan;
    if (exact && ordered) return window(snap, ranges, offset, limit);
    docs = [];
    await scan(snap, ranges, ordered && end !== undefined ? Math.min(Math.max(end, FIRST_PAGE), LAST_PAGE) : undefined, (doc) => {
      return (exact || matches(doc)) && docs.push(doc) === end && ordered;
    });
    if (ordered) return docs.slice(offset);
  }
  return docs.sort(compare).slice(offset, end);
}

/** How many documents pass the `where` of the plan. An exact plan counts index entries and reads no document. */
export async function readCount(snap: Reads, plan: ReadPlan, matches: Matcher): Promise<number> {
  if (plan.kind === "none") return 0;
  if (plan.kind === "ids") return present(await snap.getMany(plan.ids), matches).length;
  let n = 0;
  if (plan.exact) for (const range of plan.ranges) n += await snap.count(range);
  else {
    await scan(snap, plan.ranges, LAST_PAGE, (doc) => {
      if (matches(doc)) n++;
    });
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
    if (skip > 0 && i < ranges.length - 1) {
      const n = await snap.count({ ...range, limit: skip + 1 });
      if (n <= skip) {
        skip -= n;
        continue;
      }
    }
    const { docs } = await snap.query({ ...range, ...(skip > 0 && { offset: skip }), ...(limit !== undefined && { limit: limit - out.length }) });
    skip = 0;
    out = out.length === 0 ? docs : out.concat(docs);
    if (out.length === limit) break;
  }
  return out;
}

/** Hands `each` the documents of the ranges, read one after the other, until it returns true. With `size`, in pages that start at that many documents. */
async function scan(snap: Reads, ranges: readonly QueryInput[], size: number | undefined, each: (doc: JsonDoc) => unknown): Promise<void> {
  for (const range of ranges) {
    let after: Page<JsonDoc>["next"];
    do {
      const page = await snap.query({ ...range, ...(size !== undefined && { limit: size }), ...(after !== undefined && { after }) });
      for (const doc of page.docs) if (each(doc) === true) return;
      after = page.next;
      size = size && Math.min(size * 2, LAST_PAGE);
    } while (after !== undefined);
  }
}
