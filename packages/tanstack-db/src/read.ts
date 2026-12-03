import type { Cursor, IndexInfo, JsonDoc } from "@opfs-lsm/docstore";
import { compareValues, readPath } from "@opfs-lsm/docstore/internal";
import { comparesAsUtf16, type DocstoreQuery, type Order, type Plan } from "./plan.js";

/** What a read needs of a docstore snapshot. */
export interface Snapshot {
  readonly indexes: ReadonlyMap<string, IndexInfo>;
  query(q: object): Promise<{ readonly docs: JsonDoc[]; readonly next?: Cursor }>;
  getMany(ids: readonly string[]): Promise<(JsonDoc | undefined)[]>;
}

/**
 * The leading order value of the last row a limited read returned. Every
 * row that passes the `where` and sorts at or before it is loaded.
 */
export type Boundary = { readonly order: Order; readonly value: unknown };

type Found = { readonly docs: readonly JsonDoc[]; readonly boundary?: Boundary };

const FIRST_PAGE = 16;
const LAST_PAGE = 4096;

export async function read(snap: Snapshot, plan: Plan, match: (doc: JsonDoc) => boolean): Promise<Found> {
  switch (plan.kind) {
    case "ids":
      return { docs: (await snap.getMany(plan.ids)).filter((d): d is JsonDoc => d !== undefined && match(d)) };
    case "scan":
      return { docs: (await snap.query({})).docs.filter(match) };
    case "ranges": {
      const { first } = plan;
      if (!first) {
        const pages = await Promise.all(plan.ranges.map((q) => snap.query(q)));
        return { docs: pages.flatMap((p) => p.docs.filter(match)) };
      }
      const { order, limit } = first;
      const path = order.path.split(".");
      const parts = await Promise.all(plan.ranges.map((q) => firstMatches(snap, q, match, limit)));
      const docs = parts.flat().sort((a, b) => compareRows(a, b, order, path)).slice(0, limit);
      if (!inOrder(docs, order, path)) {
        return read(snap, { kind: "ranges", ranges: plan.ranges }, match);
      }
      if (docs.length < limit) return { docs };
      return { docs, boundary: { order, value: readPath(docs[limit - 1]!, path) } };
    }
  }
}

/** The first `want` rows of one range that pass `match`, read in pages that grow while few rows pass. */
async function firstMatches(snap: Snapshot, q: DocstoreQuery, match: (doc: JsonDoc) => boolean, want: number) {
  const out: JsonDoc[] = [];
  let after: Cursor | undefined;
  let size = Math.max(want, FIRST_PAGE);
  for (;;) {
    const page = await snap.query({ ...q, limit: size, ...(after !== undefined && { after }) });
    for (const doc of page.docs) {
      if (!match(doc)) continue;
      out.push(doc);
      if (out.length === want) return out;
    }
    if (page.next === undefined) return out;
    after = page.next;
    size = Math.min(size * 2, LAST_PAGE);
  }
}

/** The boundary a limited read would set if `docs` were every row that passes its `where`. */
export function boundaryOf(docs: readonly JsonDoc[], { order, limit }: { readonly order: Order; readonly limit: number }): Boundary | undefined {
  if (docs.length < limit) return undefined;
  const path = order.path.split(".");
  if (!inOrder(docs, order, path)) return undefined;
  const sorted = docs.toSorted((a, b) => compareRows(a, b, order, path));
  return { order, value: readPath(sorted[limit - 1]!, path) };
}

/** Whether index order sorts `docs` as TanStack does: no collated strings, and lexical ones that compare alike in both orders. */
function inOrder(docs: readonly JsonDoc[], order: Order, path: readonly string[]): boolean {
  return docs.every((d) => {
    const v = readPath(d, path);
    return typeof v !== "string" || (order.lexical && comparesAsUtf16(v));
  });
}

export function atOrBefore(doc: JsonDoc, boundary: Boundary): boolean {
  return compareOrder(readPath(doc, boundary.order.path.split(".")), boundary.value, boundary.order) <= 0;
}

function compareRows(a: JsonDoc, b: JsonDoc, order: Order, path: readonly string[]): number {
  return compareOrder(readPath(a, path), readPath(b, path), order) || compareValues(a.id, b.id);
}

/** TanStack's placement of null and missing values, and the index's order for the rest. */
function compareOrder(x: unknown, y: unknown, order: Order): number {
  const xNull = x === null || x === undefined;
  const yNull = y === null || y === undefined;
  if (xNull || yNull) {
    if (xNull && yNull) return 0;
    return (xNull ? -1 : 1) * (order.nulls === "first" ? 1 : -1);
  }
  const c = compareValues(x, y);
  return order.reverse ? -c : c;
}
