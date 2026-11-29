/**
 * IMP-MISSING (counterexample). Implicit invariant: a document that lacks a
 * field of an index's `by`, or the text field of a text index, is simply not
 * in that index ("A document without the field has no entry", README Text;
 * "A missing path is not here: it means 'not in this index'", src/derive.ts).
 * So whether a write is refused for "a value an index cannot hold" must not
 * depend on the order of the fields in `by`.
 *
 * `indexEntries` returns at the first path it reads: a value that is not a
 * scalar at an earlier path throws "document" before a later path is seen to
 * be missing. The same document is refused under by ["a", "b"] and stored
 * under by ["b", "a"]; a text index refuses a document without its text
 * field; and a backfill fails an index that the document is not in.
 *
 * Exits 1 while any case below differs from the invariant.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/cex-missing-path-order.ts
 */
import "fake-indexeddb/auto";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { collection, defineSchema, openDocStore } from "../../src/index.js";

type Doc = { id: string; a?: unknown; b?: unknown; t?: unknown };
let n = 0;
const fresh = () => openHarnessDb({ name: `cex-missing-${process.pid}-${++n}`, forceMemory: true, maxWalBytes: 1 << 30 });
const outcome = (p: Promise<unknown>) => p.then(() => "stored", (e: { code?: string }) => e.code ?? String(e));

const cases: { name: string; got: string; want: string }[] = [];

for (const by of [["a", "b"], ["b", "a"]]) {
  const kv = await fresh();
  const c = (await openDocStore(kv, defineSchema({ version: 1, collections: { d: collection<any>().index("ix", by) } }))).collection("d");
  cases.push({ name: `put {a: {}} under index by ${JSON.stringify(by)} (b is missing)`, got: await outcome(c.put({ id: "x", a: {} } as Doc)), want: "stored" });
  await kv.close();
}

{
  const kv = await fresh();
  const c = (await openDocStore(kv, defineSchema({ version: 1, collections: { d: collection<any>().text("search", "b", "t") } }))).collection("d");
  cases.push({ name: `put {b: {}} under text("search", "b", "t") (t is missing)`, got: await outcome(c.put({ id: "x", b: {} } as Doc)), want: "stored" });
  await kv.close();
}

{
  const kv = await fresh();
  const v1 = await openDocStore(kv, defineSchema({ version: 1, collections: { d: collection<any>() } }));
  await v1.collection("d").put({ id: "x", a: {} } as Doc);
  const v2 = await openDocStore(kv, defineSchema({ version: 2, collections: { d: collection<any>().index("ix", ["a", "b"]) } }));
  const read = await v2.collection("d").queryIds({ index: "ix" } as never).then((p) => JSON.stringify(p.ids), (e: { code?: string }) => e.code ?? String(e));
  cases.push({ name: "backfill of index by [a, b] over a stored {a: {}} (b is missing), then query it", got: read, want: "[]" });
  await kv.close();
}

let bad = 0;
for (const c of cases) {
  const ok = c.got === c.want;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${c.name}: got ${c.got}, want ${c.want}`);
}
if (bad > 0) {
  console.log(`IMP-MISSING COUNTEREXAMPLE: ${bad} of ${cases.length} cases`);
  process.exit(1);
}
console.log("IMP-MISSING holds");
