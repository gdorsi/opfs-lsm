/**
 * P1. For every load the planner accepts, `read(snap, plan, compile(where))`
 * returns what TanStack's own evaluator keeps of every stored document:
 *
 * - a read with no `first` returns exactly the documents the where keeps;
 * - a `first` read with no boundary returns all of them;
 * - a `first` read with a boundary returns `limit` of them, every one at or
 *   before the boundary in TanStack's order, and every kept document strictly
 *   before the boundary;
 * - `atOrBefore(doc, boundary)` agrees with TanStack's comparator on every
 *   stored document, kept or not.
 *
 * It calls docstore and the planner directly, with no live query, so it runs
 * thousands of loads. Its domain stays inside the README's preconditions (one
 * type plus null per field, NFC text) and widens everything else the
 * live-query differentials fix: long strings past `queryable`'s 256 units,
 * `in` lists past MAX_RANGES, equal and inverted bounds, ids no document can
 * have, a unique index whose field some documents lack, a three-field index,
 * two text indexes, a multi index, nested and/or/not, orders on every field,
 * and the two reads of a cursor as TanStack's utils/cursor.js builds them.
 *
 * IMPLICIT_PLAN_RUNS (default 2,000 document sets, 40 loads each) and
 * IMPLICIT_PLAN_SEED replay or widen it.
 */
import "fake-indexeddb/auto";
import { collection, defineSchema, openDocStore, type JsonDoc } from "@opfs-lsm/docstore";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { compileSingleRowExpression, IR, makeComparator, toBooleanPredicate, type LoadSubsetOptions } from "@tanstack/db";
import fc from "fast-check";
import { compile, loadReads, planRead, type Plan } from "../../src/plan.ts";
import { atOrBefore, read } from "../../src/read.ts";

type Doc = { id: string; a: number | null; b: string | null; c: boolean | null; m: { r: number | null }; u?: number; t: string; tags: string[] };

const schema = defineSchema({
  version: 1,
  collections: {
    docs: collection<Doc>()
      .index("byA", "a")
      .index("byB", "b")
      .index("byAB", ["a", "b"])
      .index("byBA", ["b", "a"])
      .index("byCA", ["c", "a"])
      .index("byCAB", ["c", "a", "b"])
      .index("byMR", "m.r")
      .index("byCMR", ["c", "m.r"])
      .unique("byU", "u")
      .index("byTags", "tags[]")
      .text("searchC", "c", "t")
      .text("searchA", "a", "t"),
  },
});

const IDS = ["a", "B", "b", "ä", "Z", "\u{1F600}", "Ａ", "", "10", "9", "a b", "é", "_", "x".repeat(1024), "d0", "d1", "d2", "d3", "d4", "d5"];
const NUMBERS = [-1e20, -1.5, -0.25, 0, 0.1, 1, 2, 3, 2 ** 53, 2 ** 53 + 2, 1e21];
const STRINGS = ["", "a", "A", "ab", "b", "é", "\u{1F600}", "Ａ", "퟿", "", "z", "\u0000", "10", "9", "x".repeat(300)];
const TEXTS = ["red apple", "Green pie", "apple_pie", "", "x-ray APPLE", "ΟΔΟΣ ΑΣΑ", "naïve café", "İstanbul", "straße", "ǅemal", "xJ̌y"];
const PATTERNS = ["%apple%", "%PIE%", "%e%", "%İ%", "%i%", "%ss%", "%ß%", "%ǅ%", "%ǆ%", "%_%", "%%", "%ΑΣ%", "%ας%", "%a_p%", "red apple", "%e p%", "%J̌%", "%ǰ%", "%x-r%"];

type Field = "a" | "b" | "c" | "m.r" | "u" | "id" | "t";
const FIELDS: readonly Field[] = ["a", "b", "c", "m.r", "u", "id"];

const valueOf = (f: Field): fc.Arbitrary<unknown> =>
  f === "a" || f === "m.r"
    ? fc.constantFrom(...NUMBERS)
    : f === "b" || f === "t"
      ? fc.constantFrom(...STRINGS)
      : f === "c"
        ? fc.boolean()
        : f === "u"
          ? fc.integer({ min: -1, max: 21 })
          : fc.constantFrom(...IDS, "", "x".repeat(1025), "\uD800", "nope");

const ref = (path: string) => new IR.PropRef(path.split("."));
const val = (v: unknown) => new IR.Value(v);
const fn = (name: string, ...args: IR.BasicExpression[]) => new IR.Func(name, args);

const leafArb: fc.Arbitrary<IR.BasicExpression<boolean>> = fc.oneof(
  {
    weight: 6,
    arbitrary: fc.constantFrom(...FIELDS).chain((f) =>
      fc
        .record({
          op: fc.constantFrom("eq", "gt", "gte", "lt", "lte"),
          v: fc.option(valueOf(f), { nil: null, freq: 8 }),
          flip: fc.boolean(),
        })
        .map(({ op, v, flip }) => (flip ? fn(op, val(v), ref(f)) : fn(op, ref(f), val(v))) as IR.BasicExpression<boolean>),
    ),
  },
  {
    weight: 3,
    arbitrary: fc.constantFrom(...FIELDS).chain((f) =>
      fc
        .oneof(
          { weight: 6, arbitrary: fc.array(fc.option(valueOf(f), { nil: null, freq: 6 }), { maxLength: 5 }) },
          { weight: 1, arbitrary: fc.array(valueOf(f), { minLength: 60, maxLength: 70 }) },
        )
        .map((vs) => fn("in", ref(f), val(vs)) as IR.BasicExpression<boolean>),
    ),
  },
  {
    weight: 1,
    arbitrary: fc
      .record({ op: fc.constantFrom("like", "ilike"), f: fc.constantFrom<Field>("t", "t", "b"), p: fc.constantFrom(...PATTERNS) })
      .map(({ op, f, p }) => fn(op, ref(f), val(p)) as IR.BasicExpression<boolean>),
  },
  { weight: 1, arbitrary: fc.constantFrom(...FIELDS).map((f) => fn("isNull", ref(f)) as IR.BasicExpression<boolean>) },
);

const whereArb: fc.Arbitrary<IR.BasicExpression<boolean>> = fc.letrec<{ w: IR.BasicExpression<boolean> }>((tie) => ({
  w: fc.oneof(
    { depthSize: "small", withCrossShrink: true },
    { weight: 4, arbitrary: leafArb },
    { weight: 3, arbitrary: fc.array(tie("w"), { minLength: 2, maxLength: 4 }).map((xs) => fn("and", ...xs) as IR.BasicExpression<boolean>) },
    { weight: 1, arbitrary: fc.array(tie("w"), { minLength: 2, maxLength: 2 }).map((xs) => fn("or", ...xs) as IR.BasicExpression<boolean>) },
    { weight: 1, arbitrary: tie("w").map((x) => fn("not", x) as IR.BasicExpression<boolean>) },
  ),
})).w;

type Load = {
  where?: IR.BasicExpression<boolean>;
  order?: { field: Field; direction: "asc" | "desc"; nulls: "first" | "last"; stringSort: "lexical" | "locale" };
  limit?: number;
  offset?: number;
  /** The leading order value TanStack's next page starts from, as its cursor names it. */
  cursor?: { value: unknown };
};

const loadArb: fc.Arbitrary<Load> = fc
  .record({
    where: fc.option(whereArb, { nil: undefined, freq: 8 }),
    order: fc.option(
      fc.record({
        field: fc.constantFrom<Field>("a", "b", "c", "m.r", "u", "id"),
        direction: fc.constantFrom("asc", "desc"),
        nulls: fc.constantFrom("first", "last"),
        stringSort: fc.constantFrom("lexical", "locale"),
      }),
      { nil: undefined, freq: 2 },
    ),
    limit: fc.option(fc.integer({ min: 0, max: 10 }), { nil: undefined, freq: 4 }),
    offset: fc.option(fc.integer({ min: 0, max: 3 }), { nil: undefined, freq: 2 }),
    cursor: fc.option(fc.constant(true), { nil: undefined, freq: 2 }),
  })
  .chain((l) => {
    if (!l.order) return fc.constant({ ...l, limit: undefined, offset: undefined, cursor: undefined } as Load);
    // TanStack's cursor value is the order value of a row it holds, so it has the field's type, or is null.
    if (!l.cursor) return fc.constant({ ...l, cursor: undefined } as Load);
    return fc.option(valueOf(l.order.field), { nil: null, freq: 5 }).map((value) => ({ ...l, cursor: { value } }) as Load);
  });

/** TanStack's `followsBoundary` and `buildCursorCurrent` (utils/cursor.js), for one leading order value. */
function cursorOf(order: NonNullable<Load["order"]>, value: unknown) {
  const e = ref(order.field);
  const nullish = fn("or", fn("isNull", e), fn("isUndefined", e));
  const whereFrom =
    value == null
      ? order.nulls === "first"
        ? fn("not", nullish)
        : val(false)
      : order.nulls === "last"
        ? fn("or", fn(order.direction === "asc" ? "gt" : "lt", e, val(value)), nullish)
        : fn(order.direction === "asc" ? "gt" : "lt", e, val(value));
  const whereCurrent = value == null ? nullish : fn("eq", e, val(value));
  return { whereFrom, whereCurrent } as LoadSubsetOptions["cursor"];
}

const fieldsArb = fc.record({
  a: fc.option(fc.constantFrom(...NUMBERS), { nil: null, freq: 5 }),
  b: fc.option(fc.constantFrom(...STRINGS), { nil: null, freq: 5 }),
  c: fc.option(fc.boolean(), { nil: null, freq: 4 }),
  m: fc.record({ r: fc.option(fc.constantFrom(...NUMBERS), { nil: null, freq: 5 }) }),
  t: fc.constantFrom(...TEXTS),
  tags: fc.uniqueArray(fc.constantFrom("x", "y", "z"), { maxLength: 2 }),
  withU: fc.boolean(),
});

const docsArb = fc
  .uniqueArray(fc.constantFrom(...IDS), { minLength: 0, maxLength: IDS.length })
  .chain((ids) => fc.tuple(...ids.map((id, i) => fieldsArb.map(({ withU, ...f }): Doc => ({ id, ...(withU && { u: i }), ...f })))));

function toOptions(l: Load): LoadSubsetOptions {
  return {
    where: l.where,
    ...(l.order && {
      orderBy: [{ expression: ref(l.order.field), compareOptions: { direction: l.order.direction, nulls: l.order.nulls, stringSort: l.order.stringSort } }],
    }),
    ...(l.limit !== undefined && { limit: l.limit }),
    ...(l.offset !== undefined && { offset: l.offset }),
    ...(l.order && l.cursor && { cursor: cursorOf(l.order, l.cursor.value) }),
  } as LoadSubsetOptions;
}

const valueAt = (doc: JsonDoc, path: string): unknown => path.split(".").reduce<any>((v, s) => (v == null ? v : v[s]), doc);

const stats = { cursors: 0, loads: 0, ids: 0, scan: 0, ranges: 0, first: 0, boundary: 0, whole: 0, short: 0, atOrBefore: 0 };

/** An expression as the TanStack call that builds it. */
function show(e: IR.BasicExpression | undefined): string {
  if (!e) return "undefined";
  if (e.type === "ref") return e.path.join(".");
  if (e.type === "val") return JSON.stringify(e.value, (k, v) => (k !== "where" && typeof v === "string" && v.length > 40 ? `<${v.length} units>` : v));
  return `${e.name}(${e.args.map(show).join(", ")})`;
}

function fail(message: string, detail: Record<string, unknown>): never {
  console.error(`P1 violated: ${message}`);
  if (detail.load) detail = { ...detail, load: { ...(detail.load as Load), where: show((detail.load as Load).where) } };
  console.error(JSON.stringify(detail, (k, v) => (k !== "where" && typeof v === "string" && v.length > 40 ? `${v.slice(0, 8)}…(${v.length})` : v), 2));
  process.exit(1);
}

/**
 * IMPLICIT_PLAN_MUTANT breaks the plan on purpose, so a run shows the check
 * can see the break: `drop-range` drops the last of several ranges, `gt-for-gte`
 * makes an inclusive bound exclusive, `nulls` puts null rows on the wrong side
 * of a limited read.
 */
const mutant = process.env.IMPLICIT_PLAN_MUTANT;
function mutate(plan: Plan): Plan {
  if (plan.kind !== "ranges") return plan;
  if (mutant === "drop-range" && plan.ranges.length > 1) return { ...plan, ranges: plan.ranges.slice(0, -1) };
  if (mutant === "gt-for-gte") return { ...plan, ranges: plan.ranges.map(({ gte, ...q }) => (gte === undefined ? q : { ...q, gt: gte })) };
  if (mutant === "nulls" && plan.first) {
    const order = plan.first.order;
    return { ...plan, first: { ...plan.first, order: { ...order, nulls: order.nulls === "first" ? "last" : "first" } } };
  }
  return plan;
}

const runs = Number(process.env.IMPLICIT_PLAN_RUNS ?? 2000);
const seed = Number(process.env.IMPLICIT_PLAN_SEED ?? 20261129);

const kv = await openHarnessDb({ name: `implicitplan${process.pid}`, forceMemory: true, maxWalBytes: 1 << 30 });
const coll = (await openDocStore({ db: kv, ...schema })).collection("docs");
let held: string[] = [];

await fc.assert(
  fc.asyncProperty(docsArb, fc.array(loadArb, { minLength: 40, maxLength: 40 }), async (docs, loads) => {
    if (held.length > 0) await coll.deleteMany(held);
    await coll.putMany(docs);
    held = docs.map((d) => d.id);
    const stored = await coll.view(async (s) => (await s.query({})).docs);
    for (const load of loads) {
      const options = toOptions(load);
      if (options.cursor) stats.cursors++;
      const reads = loadReads(options).map((r) => ({ ...r, plan: mutate(planRead(r, coll.indexes)) }));
      for (const r of reads) {
        stats.loads++;
        const naive = compileSingleRowExpression(r.where ?? val(true));
        const want = stored.filter((d) => toBooleanPredicate(naive(d)));
        const wantIds = want.map((d) => d.id).sort();
        let found: Awaited<ReturnType<typeof read>>;
        try {
          found = await coll.view((s) => read(s, r.plan, compile(r.where)));
        } catch (err) {
          fail(`read threw ${String(err)}`, { load, plan: r.plan, docs });
        }
        const gotIds = found.docs.map((d) => d.id).sort();
        if (new Set(gotIds).size !== gotIds.length) fail("a document came back twice", { load, plan: r.plan, gotIds });
        stats[r.plan.kind]++;
        const first = r.plan.kind === "ranges" ? r.plan.first : undefined;
        const effective = options.limit === undefined ? undefined : options.limit + (options.cursor ? 0 : (options.offset ?? 0));
        if (!first && load.order && effective === 0) {
          if (gotIds.some((id) => !wantIds.includes(id))) fail("a limit 0 read returned a row the where rejects", { load, plan: r.plan, gotIds });
          continue;
        }
        if (!first) {
          if (JSON.stringify(gotIds) !== JSON.stringify(wantIds)) fail("unlimited read differs from the naive filter", { load, plan: r.plan, gotIds, wantIds, docs });
          continue;
        }
        stats.first++;
        const b = found.boundary;
        if (!b) {
          if (found.docs.length < first.limit) stats.short++;
          else stats.whole++;
          if (JSON.stringify(gotIds) !== JSON.stringify(wantIds)) fail("limited read with no boundary differs from the naive filter", { load, plan: r.plan, gotIds, wantIds, docs });
          continue;
        }
        stats.boundary++;
        const o = load.order!;
        const cmp = makeComparator({ direction: o.direction, nulls: o.nulls, stringSort: o.stringSort });
        const before = (d: JsonDoc) => cmp(valueAt(d, o.field), b.value);
        if (found.docs.length !== first.limit) fail("a boundary read returned other than limit rows", { load, plan: r.plan, gotIds, limit: first.limit });
        const got = new Set(gotIds);
        for (const d of found.docs) {
          if (!wantIds.includes(d.id)) fail("a limited read returned a row the where rejects", { load, plan: r.plan, id: d.id });
          if (before(d) > 0) fail("a limited read returned a row past its boundary", { load, plan: r.plan, id: d.id, boundary: b.value });
        }
        for (const d of want) {
          if (before(d) < 0 && !got.has(d.id)) fail("a limited read missed a row before its boundary", { load, plan: r.plan, id: d.id, value: valueAt(d, o.field), boundary: b.value, gotIds, wantIds, docs });
        }
        for (const d of stored) {
          stats.atOrBefore++;
          if (atOrBefore(d, b) !== before(d) <= 0) fail("atOrBefore disagrees with TanStack's comparator", { id: d.id, value: valueAt(d, o.field), boundary: b.value, order: o });
        }
      }
    }
  }),
  { numRuns: runs, seed, endOnFailure: true },
);
await kv.close();
console.log(`P1 planner differential: HOLDS over ${runs} document sets, seed ${seed}`, stats);
