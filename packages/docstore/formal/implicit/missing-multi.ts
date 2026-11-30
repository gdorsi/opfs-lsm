/**
 * IMP-NO-ENTRY, the multi-index sibling of IMP-MISSING (missing-path-order.ts).
 * An index refuses only a document it would hold an entry for. "A multi index
 * has no entry for a document with no element", and "a unique index holds
 * only the documents that have every field of by" (README). So neither the
 * elements of the array field, nor the 1,000 distinct elements cap, nor the
 * later fields of `by` may refuse a put or fail a backfill for such a
 * document. A sorted index that is not unique reads a missing later field as
 * null, so it holds the document and refuses an element it cannot hold.
 *
 * Exits 1 if any case below differs from the invariant.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/missing-multi.ts
 */
import "fake-indexeddb/auto";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { collection, defineSchema, openDocStore } from "../../src/index.js";

type Kind = "index" | "unique";
let n = 0;
const fresh = () => openHarnessDb({ name: `multi-${process.pid}-${++n}`, forceMemory: true, maxWalBytes: 1 << 30 });
const outcome = (p: Promise<unknown>) => p.then(() => "stored", (e: { code?: string }) => e.code ?? String(e));
const schema = (version: number, kind?: Kind) =>
  defineSchema({ version, collections: { d: kind ? collection<any>()[kind]("ix", ["tags[]", "b"]) : collection<any>() } });

const DOCS: { kind: Kind; what: string; doc: Record<string, unknown>; put: string; backfill: string }[] = [
  { kind: "index", what: "tags [], b {}", doc: { id: "x", tags: [], b: {} }, put: "stored", backfill: "[]" },
  { kind: "index", what: "no tags, b {}", doc: { id: "x", b: {} }, put: "stored", backfill: "[]" },
  { kind: "index", what: "tags [{}], b missing", doc: { id: "x", tags: [{}] }, put: "document", backfill: "index-failed" },
  { kind: "unique", what: "tags [{}], b missing", doc: { id: "x", tags: [{}] }, put: "stored", backfill: "[]" },
  { kind: "unique", what: "tags [lone surrogate], b missing", doc: { id: "x", tags: ["\uD800"] }, put: "stored", backfill: "[]" },
  { kind: "unique", what: "1,001 distinct tags, b missing", doc: { id: "x", tags: Array.from({ length: 1001 }, (_, i) => i) }, put: "stored", backfill: "[]" },
  { kind: "unique", what: "tags [], b {}", doc: { id: "x", tags: [], b: {} }, put: "stored", backfill: "[]" },
];

const cases: { name: string; got: string; want: string }[] = [];
for (const { kind, what, doc, put, backfill } of DOCS) {
  {
    const kv = await fresh();
    const c = (await openDocStore({ db: kv, ...schema(1, kind) })).collection("d");
    cases.push({ name: `put {${what}} under ${kind}("ix", ["tags[]", "b"])`, got: await outcome(c.put(doc)), want: put });
    await kv.close();
  }
  {
    const kv = await fresh();
    await (await openDocStore({ db: kv, ...schema(1) })).collection("d").put(doc);
    const v2 = await openDocStore({ db: kv, ...schema(2, kind) });
    const got = await v2.collection("d").queryIds({ index: "ix" } as never).then((p) => JSON.stringify(p.ids), (e: { code?: string }) => e.code ?? String(e));
    cases.push({ name: `backfill of ${kind} ["tags[]", "b"] over a stored {${what}}, then query it`, got, want: backfill });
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
  console.log(`IMP-NO-ENTRY FAILED: ${bad} of ${cases.length} cases`);
  process.exit(1);
}
console.log(`IMP-NO-ENTRY VERIFIED: ${cases.length} cases`);
