/**
 * IMP-QUERY: every read of every index returns the documented filter and
 * sort of all documents ("Queries" in the README): the values after `eq`,
 * then the id, descending with `reverse`, a document once under a list in
 * `eq`; `count` is the number of results from `offset` up to `limit`; and the
 * pages that `limit` and `after` give, forward and back, concatenate to the
 * results with no duplicate and no skip.
 *
 * Exhaustive over every state of three ids x, y, z, each absent or holding one
 * of six bodies (states two documents of which share a unique value are
 * refused, and checked to be), once from the memtable and once from a run
 * file after an ingest, for every query of the fixed set below.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/model-states.ts
 */
import "fake-indexeddb/auto";
import { ingest, openHarnessDb } from "@opfs-lsm/kv/testing";
import { openDocStore } from "../../src/index.js";
import { entryOf, results, stored, uniqueClash, type Doc, type Query, type Scalar } from "./lib/oracle.js";
import { ALL, INDEXES, schemaAt } from "./lib/schema.js";

const BODIES: Omit<Doc, "id">[] = [
  { a: 1, b: "a", tags: [1, "a"], u: 1, ut: [1, 2], t: "Ab c" },
  { a: "a", b: "a", tags: ["a"], u: "a", ut: ["a"], t: "abc" },
  { a: null, b: 1, tags: [], t: null },
  { a: 1, b: true, tags: [true, 1, 1], u: true, t: "c" },
  { b: "a\u0000", tags: ["é"], u: "", ut: [] },
  { a: "ab", b: 1, u: 2, ut: [3], t: "b ab" },
];
const IDS = ["x", "y", "z"];
const BOUND: Scalar[] = [null, 1, "a", "ab"];
const EQ: (Scalar | Scalar[])[] = [1, "a", true, [1, "a"], [], ["a", "a", null]];
const MATCH = ["a", "AB", "c b", " ", "z", "bc"];

function bounds(): Query[] {
  const out: Query[] = [{}, { startsWith: "a" }, { startsWith: "" }, { gte: 1, lt: "ab" }];
  for (const v of BOUND) out.push({ gt: v }, { gte: v }, { lt: v }, { lte: v });
  return out;
}

/** The queries of the set on `index` (undefined: the rows). */
function queriesOn(index: string | undefined): Query[] {
  if (index === undefined) {
    return [{}, { eq: ["x"] }, { eq: ["w"] }, { gt: "x" }, { gte: "y" }, { lt: "y" }, { lte: "x" }, { startsWith: "x" }, { gt: "x", lt: "z" }];
  }
  const ix = INDEXES[index]!;
  const slots = ix.unique ? EQ.filter((v) => !Array.isArray(v)) : EQ;
  const out: Query[] = bounds();
  if (ix.by.length === 1) for (const s of slots) out.push({ eq: [s] });
  else {
    for (const s of slots) for (const q of [{}, { gt: 1 }, { lte: "a" }, { startsWith: "a" }]) out.push({ eq: [s], ...q });
    for (const s of slots) for (const t of slots) out.push({ eq: [s, t] });
  }
  if (ix.text !== undefined) for (const m of MATCH) out.push({ match: m }, { match: m, gte: 1 });
  return out.map((q) => ({ index, ...q }));
}

const show = (v: unknown) => JSON.stringify(v);
let failures = 0;
function expect(what: string, got: unknown, want: unknown, ctx: unknown): void {
  if (show(got) === show(want)) return;
  console.error(`VIOLATION ${what}\n  state: ${show(ctx)}\n  got:  ${show(got)}\n  want: ${show(want)}`);
  if (++failures > 5) process.exit(1);
}

async function checkQuery(c: any, docs: Doc[], q: Query, ctx: unknown): Promise<number> {
  const ix = q.index === undefined ? undefined : INDEXES[q.index];
  const want = results(docs, ix, q);
  const at = { ctx, q };
  expect("queryIds", (await c.queryIds(q)).ids, want.map((h) => h.id), at);
  expect("queryEntries", (await c.queryEntries(q)).entries, want.map((h) => entryOf(h, ix)), at);
  expect("query", (await c.query(q)).docs, want.map((h) => h.doc), at);
  expect("count", await c.count(q), want.length, at);
  expect("count limit 2", await c.count({ ...q, limit: 2 }), Math.min(2, want.length), at);
  expect("count offset 1", await c.count({ ...q, offset: 1 }), Math.max(0, want.length - 1), at);
  const off = await c.query({ ...q, offset: 1, limit: 1 });
  expect("offset 1 limit 1", { docs: off.docs, more: off.next !== undefined }, { docs: want.slice(1, 2).map((h) => h.doc), more: want.length > 2 }, at);
  let calls = 7;
  for (const limit of [1, 2]) {
    const ids: string[] = [];
    let pages = 0;
    for (let after: string | undefined; ; ) {
      const p = await c.queryIds({ ...q, limit, ...(after ? { after } : {}) });
      calls++;
      pages++;
      ids.push(...p.ids);
      if (p.next === undefined) break;
      if (p.ids.length !== limit) expect("a page before the last is full", p.ids.length, limit, at);
      after = p.next;
      if (pages > docs.length * 4 + 2) {
        expect("pages end", pages, "<= results", at);
        break;
      }
    }
    expect(`pages of ${limit}`, { ids, pages }, { ids: want.map((h) => h.id), pages: Math.max(1, Math.ceil(want.length / limit)) }, at);
  }
  return calls;
}

const t0 = performance.now();
let states = 0;
let refused = 0;
let reads = 0;
const options = BODIES.length + 1;
for (let s = 0; s < options ** IDS.length; s++) {
  const docs: Doc[] = [];
  for (let i = 0, r = s; i < IDS.length; i++, r = Math.floor(r / options)) {
    if (r % options > 0) docs.push(stored({ id: IDS[i]!, ...BODIES[(r % options) - 1]! }));
  }
  const kv = await openHarnessDb({ name: `implicit-states-${process.pid}-${s}`, forceMemory: true, maxWalBytes: 1 << 30 });
  try {
    const c = (await openDocStore({ db: kv, ...schemaAt(1, ALL) })).collection("d") as any;
    const clash = ALL.some((n) => INDEXES[n]!.unique && uniqueClash(docs, INDEXES[n]!));
    try {
      await c.putMany(docs);
      if (clash) expect("putMany of a unique clash", "stored", "unique", docs);
    } catch (err) {
      if (!clash || (err as { code?: string }).code !== "unique") throw err;
      expect("a refused putMany stores nothing", (await c.queryIds({})).ids, [], docs);
      refused++;
      continue;
    }
    for (const layout of ["memtable", "run file"]) {
      if (layout === "run file") await ingest(kv);
      for (const index of [undefined, ...ALL]) for (const q of queriesOn(index)) for (const reverse of [false, true]) reads += await checkQuery(c, docs, reverse ? { ...q, reverse } : q, { layout, docs });
      for (const index of ALL.filter((n) => INDEXES[n]!.unique)) {
        const code = await c.queryIds({ index, eq: [[1]] }).then(() => "no error", (e: { code?: string }) => e.code);
        expect("a list in eq on a unique index", code, "query", index);
      }
      states++;
    }
  } finally {
    await kv.close();
  }
}
if (failures > 0) process.exit(1);
console.log(`IMP-QUERY VERIFIED: ${states} states (${refused} refused), ${reads} reads, ${((performance.now() - t0) / 1000).toFixed(1)} s`);
