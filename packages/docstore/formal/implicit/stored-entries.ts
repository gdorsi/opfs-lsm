/**
 * IMP-STORED: the two sides of `entriesOf` are one derivation (src/derive.ts).
 * The "next" side encodes an entry's included fields to UTF-8; the "stored"
 * side keeps them as JSON text, and `diffEntries` encodes one only to compare
 * it. The size rule reads `value.length * 3 * n > MAX && bytes * n > MAX`, a
 * shortcut for `bytes * n > MAX` (MAX = 1 MiB, n entries) that holds only
 * because a UTF-16 unit is at most 3 UTF-8 bytes. What that must give:
 *
 * 1. Size rule, both sides, at the boundary: a document is refused with
 *    "fields-too-large" iff its included fields' UTF-8 bytes times its entry
 *    count pass 1 MiB. Exhaustive over n in {1, 2, 3, 7, 1000} entries, fields
 *    of 1-, 2-, 3- and 4-byte characters, and byte totals from MAX - n - 1 to
 *    MAX + 2n, sorted and multi indexes. Then through the real store: a put at
 *    exactly 1 MiB is stored, one byte more throws "document".
 * 2. Same entries: for every document the "next" side holds, the "stored" side
 *    gives the same keys, and each value encodes to the next side's bytes.
 * 3. Diff: `diffEntries(stored(before), next(after))` removes exactly the keys
 *    `after` lacks and writes exactly the entries that are new or whose value
 *    bytes changed, in list order; a document diffed against itself writes
 *    and removes nothing. Both diff paths (up to 16 entries a side, and more).
 *
 * Property: RUNS pairs of documents (default 10,000) over sorted, multi, unique,
 * text and include indexes, with astral characters, lone surrogates and a
 * "__proto__" field, seed SEED.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/stored-entries.ts [RUNS] [SEED]
 */
import "fake-indexeddb/auto";
import fc from "fast-check";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { bind, encodeCatalog, normalizeSchema, reconcile, type BoundCollection } from "../../src/catalog.js";
import { diffEntries, entriesOf, indexEntries, type StoredDoc, type StoredEntry } from "../../src/derive.js";
import { collection, defineSchema, openDocStore } from "../../src/index.js";
import { keyString, utf8Bytes } from "../../src/keys.js";

const RUNS = Number(process.argv[2] ?? 10000);
const SEED = Number(process.argv[3] ?? 20261129);
const MAX = 1024 * 1024;
const utf8 = new TextEncoder();
const fail = (what: string, ctx: unknown): never => {
  console.error(`VIOLATION ${what}: ${JSON.stringify(ctx)?.slice(0, 400)}`);
  process.exit(1);
};
const same = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const bytesOf = (v: Uint8Array | string) => (typeof v === "string" ? utf8.encode(v) : v);
const stored = (doc: unknown) => JSON.parse(JSON.stringify(doc)) as StoredDoc;

function boundOf(d: unknown): BoundCollection {
  const declared = normalizeSchema(defineSchema({ version: 1, collections: { d: d as never } }));
  const { catalog } = reconcile(undefined, declared)!;
  return bind(encodeCatalog(catalog), catalog, declared).collections.get("d")!;
}

const ID = utf8Bytes("x");
let boundary = 0;
{
  const sizes = boundOf(collection<any>().index("s", "k", { include: ["f"] }).index("m", "tags[]", { include: ["f"] }));
  const CHARS = ["a", "é", "€", "😀"];
  for (const n of [1, 2, 3, 7, 1000]) {
    const ix = sizes.maintained.find((p) => p.name === (n === 1 ? "s" : "m"))!;
    const tags = Array.from({ length: n }, (_, i) => i);
    for (const ch of CHARS) {
      const w = utf8.encode(ch).length;
      for (let total = Math.floor(MAX / n) * n - n - 1; total <= MAX + 2 * n; total++) {
        if (total % n !== 0) continue;
        const fieldBytes = total / n;
        // {"f":"…"} is 8 bytes around the string.
        const body = fieldBytes - 8;
        const s = ch.repeat(Math.floor(body / w)) + "a".repeat(body % w);
        const doc = stored({ id: "x", k: 1, tags, f: s });
        const want = fieldBytes * n > MAX;
        const next = indexEntries(ix, ID, doc, "next");
        const old = indexEntries(ix, ID, doc, "stored");
        for (const [side, got] of [["next", next], ["stored", old]] as const) {
          const refused = typeof got === "string" && got.endsWith("(fields too large)");
          if (refused !== want || (!refused && !Array.isArray(got))) fail(`${side} side, ${n} entries of ${fieldBytes} field bytes (${ch})`, got);
        }
        if (Array.isArray(next) && Array.isArray(old)) {
          if (next.length !== n || old.length !== n) fail("one entry per element", { n, next: next.length, stored: old.length });
          if (!same(bytesOf(old[0]!.value), bytesOf(next[0]!.value)) || bytesOf(next[0]!.value).length !== fieldBytes) fail("the stored value encodes to the next value", { n, fieldBytes, ch });
        }
        boundary++;
      }
    }
  }

  for (const [fieldBytes, want] of [[MAX, "stored"], [MAX + 1, "document"]] as const) {
    const kv = await openHarnessDb({ name: `stored-entries-${process.pid}-${fieldBytes}`, forceMemory: true, maxWalBytes: 1 << 30 });
    const c = (await openDocStore({ db: kv, ...defineSchema({ version: 1, collections: { d: collection<any>().index("s", "k", { include: ["f"] }) } }) })).collection("d");
    const body = fieldBytes - 8;
    const got = await c.put({ id: "x", k: 1, f: "é".repeat(Math.floor(body / 2)) + "a".repeat(body % 2) }).then(
      () => "stored",
      (e: { code?: string }) => e.code ?? String(e),
    );
    if (got !== want) fail(`put with ${fieldBytes} bytes of included fields`, { got, want });
    await kv.close();
  }
}

const coll = boundOf(
  collection<any>()
    .index("plain", ["a", "b"])
    .index("cov", "a", { include: ["b", "t", "__proto__"] })
    .index("mcov", ["tags[]", "a"], { include: ["t", "b"] })
    .unique("uniq", "u")
    .text("search", "a", "t"),
);
const scalar = fc.oneof(fc.constant(null), fc.boolean(), fc.integer({ min: -3, max: 3 }), fc.double({ noNaN: true, noDefaultInfinity: true }), fc.string({ maxLength: 4, unit: "binary" }));
const value = fc.oneof({ weight: 8, arbitrary: scalar }, { weight: 1, arbitrary: fc.constant(undefined) }, { weight: 1, arbitrary: fc.dictionary(fc.string({ maxLength: 2 }), scalar, { maxKeys: 2 }) });
const docArb = fc.record({
  a: value,
  b: value,
  t: fc.oneof(fc.string({ maxLength: 12, unit: "binary" }), fc.constant(null), fc.constant(undefined)),
  u: value,
  tags: fc.oneof(fc.array(scalar, { maxLength: 40, size: "max" }), fc.constant(undefined)),
  ["__proto__"]: value,
});
const doc = (d: Record<string, unknown>) => {
  const out: Record<string, unknown> = Object.create(null);
  out["id"] = "x";
  for (const [k, v] of Object.entries(d)) if (v !== undefined) Object.defineProperty(out, k, { value: v, enumerable: true });
  return stored(out);
};
/** The entries of the "next" side, or undefined when an index cannot hold the document. */
const nextOf = (d: StoredDoc) => {
  try {
    return entriesOf(coll, ID, d, "next");
  } catch {
    return undefined;
  }
};

let pairs = 0;
let held = 0;
let large = 0;
fc.assert(
  fc.property(docArb, docArb, fc.boolean(), (x, y, keep) => {
    const before = doc(x);
    const after = keep ? doc(x) : doc({ ...x, ...y });
    const was = entriesOf(coll, ID, before, "stored");
    const wasNext = nextOf(before);
    if (wasNext) {
      held++;
      if (was.length !== wasNext.length || was.some((e, i) => !same(e.key, wasNext[i]!.key) || !same(bytesOf(e.value), bytesOf(wasNext[i]!.value)))) {
        fail("the stored side gives the next side's entries", before);
      }
    }
    const now = nextOf(after);
    if (!now) return;
    pairs++;
    if (was.length > 16 || now.length > 16) large++;
    const { remove, write } = diffEntries(was, now);
    const old = new Map<string, StoredEntry>(was.map((e) => [keyString(e.key), e]));
    const keys = new Set(now.map((e) => keyString(e.key)));
    const wantRemove = was.filter((e) => !keys.has(keyString(e.key))).map((e) => keyString(e.key));
    const wantWrite = now.filter((e) => {
      const o = old.get(keyString(e.key));
      return !o || !same(bytesOf(o.value), e.value);
    });
    if (JSON.stringify(remove.map(keyString)) !== JSON.stringify(wantRemove)) fail("diff removes exactly the keys after lacks", { before, after });
    if (write.length !== wantWrite.length || write.some((e, i) => e !== wantWrite[i])) fail("diff writes exactly the new or changed entries", { before, after });
    if (keep && wasNext && (remove.length > 0 || write.length > 0)) fail("a document diffed against itself writes nothing", before);
  }),
  { numRuns: RUNS, seed: SEED },
);

console.log(
  `IMP-STORED VERIFIED size rule: ${boundary} documents at the 1 MiB boundary (1 to 1000 entries, 1- to 4-byte characters), both sides, and put at 1 MiB and 1 MiB + 1 through the store; ` +
    `HOLDS same entries and diff: ${RUNS} runs seed ${SEED}, ${held} documents both sides hold, ${pairs} diffs (${large} past 16 entries a side)`,
);
