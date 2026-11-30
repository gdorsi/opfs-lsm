/**
 * IMP-NO-ENTRY (counterexample), the multi-index sibling of IMP-MISSING
 * (cex-missing-path-order.ts, #504). Implicit invariant: an index refuses
 * only a document it would hold an entry for. "Why one document cannot be in
 * one index. A missing path is not here: it means 'not in this index'"
 * (src/derive.ts), "no email, so no entry and no conflict" (README, Unique),
 * "an empty array gives no entry" (README, Multi).
 *
 * `indexEntries` checks each element of the array field, and the 1,000
 * distinct elements cap, before it reads the later fields of `by`, and it
 * checks the later fields even when the array is empty. Only the first field
 * of a multi index can hold the array, so no reordering of `by` avoids it.
 * A put is refused, and a backfill fails the index, for documents that have
 * no entry in it.
 *
 * Exits 1 while any case below differs from the invariant.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/cex-missing-multi.ts
 */
import "fake-indexeddb/auto";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { collection, defineSchema, openDocStore } from "../../src/index.js";

let n = 0;
const fresh = () => openHarnessDb({ name: `cex-multi-${process.pid}-${++n}`, forceMemory: true, maxWalBytes: 1 << 30 });
const outcome = (p: Promise<unknown>) => p.then(() => "stored", (e: { code?: string }) => e.code ?? String(e));
const schema = (version: number, indexed: boolean) =>
  defineSchema({ version, collections: { d: indexed ? collection<any>().index("ix", ["tags[]", "b"]) : collection<any>() } });

const DOCS: { what: string; doc: Record<string, unknown> }[] = [
  { what: "tags [{}], b missing", doc: { id: "x", tags: [{}] } },
  { what: "tags [lone surrogate], b missing", doc: { id: "x", tags: ["\uD800"] } },
  { what: "1,001 distinct tags, b missing", doc: { id: "x", tags: Array.from({ length: 1001 }, (_, i) => i) } },
  { what: "tags [], b {}", doc: { id: "x", tags: [], b: {} } },
];

const cases: { name: string; got: string; want: string }[] = [];
for (const { what, doc } of DOCS) {
  {
    const kv = await fresh();
    const c = (await openDocStore(kv, schema(1, true))).collection("d");
    cases.push({ name: `put {${what}} under index("ix", ["tags[]", "b"])`, got: await outcome(c.put(doc)), want: "stored" });
    await kv.close();
  }
  {
    const kv = await fresh();
    await (await openDocStore(kv, schema(1, false))).collection("d").put(doc);
    const v2 = await openDocStore(kv, schema(2, true));
    const got = await v2.collection("d").queryIds({ index: "ix" } as never).then((p) => JSON.stringify(p.ids), (e: { code?: string }) => e.code ?? String(e));
    cases.push({ name: `backfill of ["tags[]", "b"] over a stored {${what}}, then query it`, got, want: "[]" });
    await kv.close();
  }
}

let bad = 0;
for (const c of cases) {
  const ok = c.got === c.want;
  if (!ok) bad++;
  console.log(`${ok ? "ok  " : "FAIL"} ${c.name}: got ${c.got}, want ${c.want}`);
}
if (bad > 0) {
  console.log(`IMP-NO-ENTRY COUNTEREXAMPLE: ${bad} of ${cases.length} cases`);
  process.exit(1);
}
console.log(`IMP-NO-ENTRY holds: ${cases.length} cases`);
