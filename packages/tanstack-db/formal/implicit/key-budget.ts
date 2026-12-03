/**
 * K1. Every query the planner builds fits docstore's 8 KiB key limit, so no
 * load fails on a key: plan.ts pins or bounds only strings of at most
 * 256 units (docstore's `queryable`), and docstore caps an index at 8 fields.
 *
 * Exhaustive over index arity 1 to 8, the worst strings per UTF-16 unit
 * (U+FFFF, U+0800 and U+D7FF at 3 bytes a unit, U+0000 escaped, U+10FFFF at
 * 2 a unit) at 256 units, and every query shape a pin can take: every field
 * pinned, a bound after the pins, an ordered read split at null, and a pinned
 * order field. Each load must run and return what the where keeps. It also
 * shows the cap is load-bearing: the same pins at 1,024 units make docstore
 * refuse the query, and a 257-unit string is not pinned.
 */
import "fake-indexeddb/auto";
import { collection, defineSchema, openDocStore } from "@opfs-lsm/docstore";
import { encodeTuple } from "@opfs-lsm/kv/tuple";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { compileSingleRowExpression, IR, toBooleanPredicate, type LoadSubsetOptions } from "@tanstack/db";
import { compile, planLoad } from "../../src/plan.ts";
import { read } from "../../src/read.ts";

type Doc = { id: string; f1: string; f2: string; f3: string; f4: string; f5: string; f6: string; f7: string; f8: string };
const F = ["f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8"] as const;
const schema = defineSchema({
  version: 1,
  collections: {
    docs: collection<Doc>()
      .index("i1", ["f1"])
      .index("i2", ["f1", "f2"])
      .index("i3", ["f1", "f2", "f3"])
      .index("i4", ["f1", "f2", "f3", "f4"])
      .index("i5", ["f1", "f2", "f3", "f4", "f5"])
      .index("i6", ["f1", "f2", "f3", "f4", "f5", "f6"])
      .index("i7", ["f1", "f2", "f3", "f4", "f5", "f6", "f7"])
      .index("i8", ["f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8"]),
  },
});

const ref = (path: string) => new IR.PropRef([path]);
const fn = (name: string, ...args: IR.BasicExpression[]) => new IR.Func(name, args);
const eq = (f: string, v: unknown) => fn("eq", ref(f), new IR.Value(v));
const and = (xs: IR.BasicExpression[]) => (xs.length === 1 ? xs[0]! : fn("and", ...xs));
const ofUnits = (c: string, units: number) => c.repeat(units / c.length);

const kv = await openHarnessDb({ name: `implicitkey${process.pid}`, forceMemory: true, maxWalBytes: 1 << 30 });
const coll = (await openDocStore({ db: kv, ...schema })).collection("docs");

let loads = 0;
let longest = 0;
async function load(options: LoadSubsetOptions, pins: number, what: string): Promise<void> {
  const docs = await coll.view(async (s) => (await s.query({})).docs);
  for (const r of planLoad(options, coll.indexes)) {
    loads++;
    if (r.plan.kind !== "ranges" || r.plan.ranges.length === 0 || r.plan.ranges.some((q) => q.eq.length < pins)) {
      console.error(`K1 setup: ${what} did not plan as ranges with ${pins} pins: ${JSON.stringify(r.plan).slice(0, 200)}`);
      process.exit(1);
    }
    for (const q of r.plan.ranges) {
      const values = [...q.eq, ...[q.gt, q.gte, q.lt, q.lte].filter((v) => v !== undefined)];
      longest = Math.max(longest, encodeTuple(values, new Uint8Array(4)).length);
    }
    let got: string[];
    try {
      got = (await coll.view((s) => read(s, r.plan, compile(r.where)))).docs.map((d) => d.id).sort();
    } catch (err) {
      console.error(`K1 violated: ${what}: the load threw ${String(err)}`);
      process.exit(1);
    }
    const keep = compileSingleRowExpression(r.where!);
    const want = docs.filter((d) => toBooleanPredicate(keep(d))).map((d) => d.id).sort();
    if (!r.plan.first && JSON.stringify(got) !== JSON.stringify(want)) {
      console.error(`K1 violated: ${what}: read ${JSON.stringify(got)}, the where keeps ${JSON.stringify(want)}`);
      process.exit(1);
    }
  }
}

const WORST = ["￿", "ࠀ", "퟿", "\u0000", "\u{10FFFF}"];
const SAFE_BOUND = ofUnits("퟿", 256);
for (const c of WORST) {
  const s = ofUnits(c, 256);
  const doc = Object.fromEntries([["id", `doc-${c.codePointAt(0)}`], ...F.map((f) => [f, s])]) as Doc;
  const nulls = { ...doc, id: `${doc.id}-null`, f8: null as unknown as string };
  await coll.putMany([doc, nulls]);
  for (let n = 1; n <= 8; n++) {
    const pins = F.slice(0, n).map((f) => eq(f, s));
    const head = F.slice(0, n - 1).map((f) => eq(f, s));
    const order = (dir: "asc" | "desc", nullsAt: "first" | "last") => [
      { expression: ref(F[n - 1]!), compareOptions: { direction: dir, nulls: nullsAt, stringSort: "lexical" } },
    ];
    await load({ where: and(pins) } as LoadSubsetOptions, n, `${n} pins of ${JSON.stringify(c)}`);
    await load({ where: and([...head, fn("gt", ref(F[n - 1]!), new IR.Value(SAFE_BOUND))]) } as LoadSubsetOptions, n - 1, `${n - 1} pins and a bound`);
    if (n > 1) {
      await load({ where: and(head), orderBy: order("asc", "last"), limit: 3 } as LoadSubsetOptions, n - 1, `${n - 1} pins, ordered with nulls split`);
      await load({ where: and(pins), orderBy: order("desc", "first"), limit: 3 } as LoadSubsetOptions, n, `${n} pins, the order field pinned`);
    }
  }
}

// The cap is what keeps the keys short: eight 1,024-unit pins pass 8 KiB, and a 257-unit string is not pinned.
const long = ofUnits("￿", 1024);
let refused = false;
try {
  await coll.view((s) => s.query({ index: "i8", eq: F.map(() => long) } as never));
} catch (err) {
  refused = /8 KiB|8192|too long|key/i.test(String(err));
  console.log(`docstore refuses the 1,024-unit pins: ${String(err).slice(0, 100)}`);
  if (!refused) console.error(`K1 setup: docstore refused the long query for another reason: ${String(err)}`);
}
if (!refused) {
  console.error("K1 setup: docstore took a query key past 8 KiB, so the cap is not what keeps loads running");
  process.exit(1);
}
const [unpinned] = planLoad({ where: eq("f1", ofUnits("a", 257)) } as LoadSubsetOptions, coll.indexes);
if (unpinned?.plan.kind !== "scan") {
  console.error(`K1 setup: a 257-unit string was pinned: ${JSON.stringify(unpinned?.plan).slice(0, 120)}`);
  process.exit(1);
}
await kv.close();
console.log(`K1: VERIFIED over arity 1..8 x ${WORST.length} worst strings x 4 shapes (${loads} reads); longest query key ${longest} bytes of 8192`);
