/**
 * IMP-MISSING. Implicit invariant: whether a write is
 * refused for "a value an index cannot hold" does not depend on the order of
 * the fields in `by`, because whether a document is in an index is decided
 * before its values are checked.
 *
 * A sorted or text index reads a missing field as null ("a document without
 * a field of by has its entry under null there", README Sorted), so a value
 * that is not a scalar beside it is refused in both orders. A unique index
 * does not hold a document that lacks a field ("a unique index holds only
 * the documents that have every field of by", README Unique), so it stores
 * the same document in both orders, and a backfill finds nothing to hold.
 *
 * Exits 1 when a case below differs from the invariant.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/missing-path-order.ts
 */
import "fake-indexeddb/auto";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { collection, defineSchema, openDocStore } from "../../src/index.js";

type Doc = { id: string; a?: unknown; b?: unknown; t?: unknown };
let n = 0;
const fresh = () => openHarnessDb({ name: `missing-${process.pid}-${++n}`, forceMemory: true, maxWalBytes: 1 << 30 });
const outcome = (p: Promise<unknown>) => p.then(() => "stored", (e: { code?: string }) => e.code ?? String(e));

const cases: { name: string; got: string; want: string }[] = [];
const open = async (decl: (c: ReturnType<typeof collection<any>>) => unknown) => {
  const kv = await fresh();
  return { kv, c: (await openDocStore(kv, defineSchema({ version: 1, collections: { d: decl(collection<any>()) as never } }))).collection("d") };
};

for (const by of [["a", "b"], ["b", "a"]]) {
  const sorted = await open((c) => c.index("ix", by));
  cases.push({ name: `put {a: {}} under index by ${JSON.stringify(by)} (b reads as null)`, got: await outcome(sorted.c.put({ id: "x", a: {} } as Doc)), want: "document" });
  await sorted.kv.close();
  const unique = await open((c) => c.unique("ix", by));
  cases.push({ name: `put {a: {}} under unique by ${JSON.stringify(by)} (b is missing)`, got: await outcome(unique.c.put({ id: "x", a: {} } as Doc)), want: "stored" });
  await unique.kv.close();
}

{
  const { kv, c } = await open((d) => d.text("search", "b", "t"));
  cases.push({ name: `put {b: 1} under text("search", "b", "t") (t is missing)`, got: await outcome(c.put({ id: "x", b: 1 } as Doc)), want: "stored" });
  cases.push({ name: `put {b: {}} under text("search", "b", "t") (t is missing)`, got: await outcome(c.put({ id: "y", b: {} } as Doc)), want: "document" });
  await kv.close();
}

for (const [kind, want] of [["unique", "[]"], ["index", "index-failed"]] as const) {
  const kv = await fresh();
  const v1 = await openDocStore(kv, defineSchema({ version: 1, collections: { d: collection<any>() } }));
  await v1.collection("d").put({ id: "x", a: {} } as Doc);
  const v2 = await openDocStore(kv, defineSchema({ version: 2, collections: { d: collection<any>()[kind]("ix", ["a", "b"]) } }));
  const read = await v2.collection("d").queryIds({ index: "ix" } as never).then((p) => JSON.stringify(p.ids), (e: { code?: string }) => e.code ?? String(e));
  cases.push({ name: `backfill of ${kind} by [a, b] over a stored {a: {}} (b is missing), then query it`, got: read, want });
  await kv.close();
}

let bad = 0;
for (const c of cases) {
  const ok = c.got === c.want;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${c.name}: got ${c.got}, want ${c.want}`);
}
if (bad > 0) {
  console.log(`IMP-MISSING FAILED: ${bad} of ${cases.length} cases`);
  process.exit(1);
}
console.log(`IMP-MISSING VERIFIED: ${cases.length} cases`);
