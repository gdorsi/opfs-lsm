/**
 * IMP-ORDER: the keys docstore writes sort, as bytes, in the documented order
 * ("Order" in the README: null < false < true < numbers < strings, -0 equals
 * 0, strings by UTF-8 bytes, then the id), and they decode back to what
 * produced them. This is what every range scan, `reverse`, and the merge of
 * a list in `eq` (which compares the bytes after each run's prefix) relies on.
 *
 * For keys made by the real `indexEntries` from stored documents:
 * - sorted ["a", "b"]: distinct (a, b, id) give distinct keys, byte order is
 *   the documented order of (a, b) then id, and decodeEntries, keyId and
 *   entryRowKey give back the values, the id and the row key;
 * - unique ["u"]: the key holds no id, distinct u give distinct keys in
 *   documented order, and the value is the id;
 * - multi ["tags[]", "b"]: one entry per distinct element, the same keys the
 *   sorted index makes for each element.
 *
 * Exhaustive over 26 values (types, signed zeros, subnormals, 2^53, U+0000 runs,
 * every UTF-8 width and its boundaries) and 7 ids.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/key-order.ts
 */
import { bind, normalizeSchema, reconcile, type BoundIndex } from "../../src/catalog.js";
import { indexEntries, type StoredDoc } from "../../src/derive.js";
import { compareBytes, decodeEntries, entryRowKey, keyId, utf8Bytes } from "../../src/keys.js";
import { compareCodePoints, compareTuple, stored, type Scalar } from "./lib/oracle.js";
import { schemaAt } from "./lib/schema.js";

const D: Scalar[] = [null, false, true, -1.5, -0, 0, 5e-324, 1, 2 ** 53, 1e308, "", "\0", "\0\0", "\0a", "a", "a\0", "a\0b", "aa", "\x7f", "\x80", "é", "߿", "ࠀ", "￿", "😀", "\u{10ffff}"];
const IDS = ["\0", "a", "a\0", "aa", "é", "￿", "😀"];

const declared = normalizeSchema(schemaAt(1, ["two", "uniq", "tags"]));
const edit = reconcile(undefined, declared)!;
const coll = bind(new Uint8Array(8), edit.catalog, declared).collections.get("d")!;
const plan = (name: string) => coll.maintained.find((p) => p.name === name)!;
const show = (v: unknown) => JSON.stringify(v);
const fail = (what: string, ctx: unknown): never => {
  console.error(`VIOLATION ${what}: ${show(ctx)}`);
  process.exit(1);
};

type Made = { key: Uint8Array; value: Uint8Array; values: Scalar[]; id: string };
function entries(p: BoundIndex, doc: Record<string, unknown>): Made[] {
  const d = stored(doc) as StoredDoc;
  const es = indexEntries(p, utf8Bytes(d.id), d);
  if (!Array.isArray(es)) return fail("an indexable document has no entries", { doc, es });
  return es.map((e) => ({ key: e.key.slice(), value: e.value.slice(), values: [], id: d.id }));
}

/** Byte order equals `order` on `made`, and equal keys only for elements `order` calls equal. */
function sameOrder(what: string, made: Made[], order: (x: Made, y: Made) => number): void {
  const byBytes = [...made].sort((x, y) => compareBytes(x.key, y.key));
  for (let i = 1; i < byBytes.length; i++) {
    const x = byBytes[i - 1]!;
    const y = byBytes[i]!;
    const bytes = compareBytes(x.key, y.key);
    const want = order(x, y);
    if (Math.sign(bytes) !== Math.sign(want)) fail(`${what}: byte order disagrees with the documented order`, { x: [x.values, x.id], y: [y.values, y.id], bytes, want });
  }
  // Adjacent agreement on a byte-sorted list is agreement on every pair, since both orders are total.
}

let keys = 0;
{
  const p = plan("two");
  const made: Made[] = [];
  for (const a of D) for (const b of D) for (const id of IDS) {
    const [e] = entries(p, { id, a, b });
    const values = [Object.is(a, -0) ? 0 : a, Object.is(b, -0) ? 0 : b];
    const m = { ...e!, values, id };
    const [dec] = decodeEntries(p.target, [{ key: m.key, value: undefined }], 0);
    if (show(dec) !== show({ id, values })) fail("decodeEntries gives back the values and the id", { got: dec, want: { id, values } });
    if (keyId(p.target, m.key) !== id) fail("keyId gives back the id", { values, id });
    if (compareBytes(entryRowKey(p.target, m.key, m.value), new Uint8Array([...coll.rows.prefix, ...utf8Bytes(id)])) !== 0) fail("entryRowKey is the row of the id", { values, id });
    made.push(m);
  }
  sameOrder("sorted [a, b]", made, (x, y) => compareTuple(x.values, y.values) || compareCodePoints(x.id, y.id));
  keys += made.length;
}
{
  const p = plan("uniq");
  const made: Made[] = [];
  for (const u of D) {
    const [e] = entries(p, { id: "a", u });
    const m = { ...e!, values: [Object.is(u, -0) ? 0 : u] };
    if (new TextDecoder().decode(m.value) !== "a") fail("a unique entry's value is its id", { u });
    const [dec] = decodeEntries(p.target, [{ key: m.key, value: "a" }], 0);
    if (show(dec) !== show({ id: "a", values: m.values })) fail("decodeEntries of a unique entry", { dec, u });
    made.push(m);
  }
  sameOrder("unique [u]", made, (x, y) => compareTuple(x.values, y.values));
  keys += made.length;
}
{
  const p = plan("tags");
  const two = plan("two");
  for (const b of [null, "a", 1]) for (const id of IDS) for (const x of D) for (const y of D) {
    const got = entries(p, { id, tags: [x, y, x], b }).map((e) => Array.from(e.key.subarray(4)).join());
    const want = [...new Map([x, y].map((t) => [show(Object.is(t, -0) ? 0 : t), t])).values()].map((t) => Array.from(entries(two, { id, a: t, b })[0]!.key.subarray(4)).join());
    if (show(got) !== show(want)) fail("a multi entry per distinct element, keyed as the sorted index keys it", { tags: [x, y, x], b, id });
    keys += got.length;
  }
}
console.log(`IMP-ORDER VERIFIED: ${keys} keys over ${D.length} values and ${IDS.length} ids`);
