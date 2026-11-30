/**
 * IMP-BOUNDS: query bounds at kv's 8 KiB key limit (src/keys.ts, `rowBounds`
 * and `indexBounds`). kv stores keys of at most 8,192 bytes and takes range
 * bounds of at most 8,193, so `key ++ FF` bounds every key that continues the
 * longest key. A row key of exactly 8,192 bytes has no stored continuation,
 * so its end bound is the next key that can exist (`rowEnd`). What that must
 * give:
 *
 * - every query returns the documented filter and order (values by UTF-8
 *   bytes, then the id; descending with `reverse`) of the stored documents,
 *   where the sorted index reads a missing field as null, below every string;
 * - it throws kv's ConstraintError iff a bound it sends kv passes 8,193 bytes
 *   ("a query value makes a range bound over kv's limit", README, Errors).
 *   The bound is the key of the query value, one byte longer for eq, gt, lte
 *   and startsWith, which end past every key that continues it. For an index
 *   `startsWith` that key has no terminator, so one byte less.
 *
 * Exhaustive over a unique and a sorted index and the rows, every op of eq,
 * gt, gte, lt, lte and startsWith, forward and back. Index values: 15 whose
 * keys are 8,190 to 8,194 bytes (last characters of 1 to 3 bytes, and U+0000,
 * which encodes as 00 FF) and 4 short ones. Row ids: row keys of 8,190 to
 * 8,194 bytes, the longest stored id, and short ones. The documents are every
 * one of those values a put stores (keys at and below the limit), and three
 * long ids. Once from the memtable, once from a run file after an ingest.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/bounds-limit.ts
 */
import "fake-indexeddb/auto";
import { ConstraintError } from "@opfs-lsm/kv";
import { ingest, openHarnessDb } from "@opfs-lsm/kv/testing";
import { collection, defineSchema, openDocStore } from "../../src/index.js";
import { compareBytes } from "../../src/keys.js";

const MAX = 8 * 1024;
const MAX_BOUND = MAX + 1;
/** The ops whose bound is the key of the query value plus one byte. */
const PAST = new Set(["eq", "gt", "lte", "startsWith"]);
const utf8 = new TextEncoder();
const bytes = (s: string) => utf8.encode(s);
/** The tuple escape of a string: each 00 becomes 00 FF. */
const escLen = (s: string) => bytes(s).length + [...s].filter((c) => c === "\0").length;
/** `64 CC CC II`, the tag, the escaped string, the terminator. */
const valueKey = (s: string) => 4 + 1 + escLen(s) + 1;
/** `64 CC CC 00`, the id. */
const rowKeyLen = (s: string) => 4 + bytes(s).length;

/** L bytes of escaped string make a unique key of exactly MAX. */
const L = MAX - 6;
const m = (k: number) => "m".repeat(k);
const NEAR = [
  m(L - 2), m(L - 1), m(L), m(L + 1), m(L + 2),
  m(L - 1) + "l", m(L - 1) + "n", m(L - 2) + "é", m(L - 3) + "€", m(L - 2) + "é" + "a",
  m(L - 3) + "\0", m(L - 2) + "\0", m(L - 1) + "\0", m(L - 2) + "\0\0", m(L - 4) + "\0" + "m",
];
const SHORT = ["a", "m", "mm", "z"];
const QUERY_VALUES = [...NEAR, ...SHORT];
const ROW_QUERY = [m(MAX - 6), m(MAX - 5), m(MAX - 4), m(MAX - 3), m(MAX - 2), m(MAX - 5) + "n", m(MAX - 6) + "é", m(1024), m(1023) + "n", ...SHORT];
const ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";

type Doc = { id: string; u?: string; s?: string };
const fail = (what: string, ctx: unknown): never => {
  console.error(`VIOLATION ${what}: ${JSON.stringify(ctx, (_k, v) => (typeof v === "string" && v.length > 24 ? `${v.length}u…${JSON.stringify(v.slice(-3))}` : v))}`);
  process.exit(1);
};

const kv = await openHarnessDb({ name: `bounds-limit-${process.pid}`, forceMemory: true, maxWalBytes: 1 << 30 });
const store = await openDocStore({ db: kv, ...defineSchema({ version: 1, collections: { d: collection<any>().unique("u", "u").index("s", "s") } }) });
const c = store.collection("d");

const docs: Doc[] = [];
const values = [...NEAR, ...SHORT];
for (let i = 0; i < values.length; i++) {
  const v = values[i]!;
  for (const [field, key] of [["u", valueKey(v)], ["s", valueKey(v) + 1]] as const) {
    const doc: Doc = { id: `${field}${ID_CHARS[i]}`, [field]: v };
    // A sorted entry ends in the id: one byte for the sorted documents.
    if (field === "s") doc.id = ID_CHARS[i]!;
    const got = await c.put(doc).then(() => "stored", (e: { code?: string }) => e.code ?? String(e));
    const want = key <= MAX ? "stored" : "document";
    if (got !== want) fail(`put of a ${key}-byte ${field} key`, { doc, got, want });
    if (got === "stored") docs.push(doc);
  }
}
docs.push({ id: m(1024) }, { id: m(1023) + "n" }, { id: "mmm" });
for (const d of docs.slice(-3)) await c.put(d);

const ops = ["eq", "gt", "gte", "lt", "lte", "startsWith"] as const;
type Op = (typeof ops)[number];
function holds(op: Op, have: Uint8Array, q: Uint8Array): boolean {
  const d = compareBytes(have, q);
  switch (op) {
    case "eq": return d === 0;
    case "gt": return d > 0;
    case "gte": return d >= 0;
    case "lt": return d < 0;
    case "lte": return d <= 0;
    case "startsWith": return have.length >= q.length && compareBytes(have.subarray(0, q.length), q) === 0;
  }
}

let queries = 0;
let refused = 0;
async function check(phase: string): Promise<void> {
  for (const target of ["u", "s", undefined] as const) {
    for (const qv of target ? QUERY_VALUES : ROW_QUERY) {
      for (const op of ops) {
        for (const reverse of [false, true]) {
          const keyLen = target ? valueKey(qv) - (op === "startsWith" ? 1 : 0) : rowKeyLen(qv);
          const boundLen = keyLen + (PAST.has(op) ? 1 : 0);
          const q = { ...(target ? { index: target } : {}), ...(op === "eq" ? { eq: [qv] } : { [op]: qv }), ...(reverse ? { reverse } : {}) };
          const got = await c.queryIds(q as never).then(
            (p) => p.ids,
            (e: unknown) => (e instanceof ConstraintError ? "ConstraintError" : String(e)),
          );
          queries++;
          if (boundLen > MAX_BOUND) {
            refused++;
            if (got !== "ConstraintError") fail(`${phase}: a ${boundLen}-byte bound throws ConstraintError`, { q, got });
            continue;
          }
          // The sorted index reads a missing field as null, which sorts before every string.
          const field = (d: Doc) => (target === "s" ? (d.s ?? null) : target ? d[target] : d.id);
          const below = (a: string | null, b: string | null) => (a === null ? (b === null ? 0 : -1) : b === null ? 1 : compareBytes(bytes(a), bytes(b)));
          const hits = docs
            .filter((d) => {
              const v = field(d);
              return v === null ? op === "lt" || op === "lte" : v !== undefined && holds(op, bytes(v), bytes(qv));
            })
            .sort((a, b) => below(field(a)!, field(b)!) || compareBytes(bytes(a.id), bytes(b.id)));
          const want = (reverse ? hits.reverse() : hits).map((d) => d.id);
          if (JSON.stringify(got) !== JSON.stringify(want)) fail(`${phase}: ${keyLen}-byte query key`, { q, got, want });
        }
      }
    }
  }
}

await check("memtable");
await ingest(kv);
await check("run file");
await kv.close();
console.log(`IMP-BOUNDS VERIFIED: ${queries} queries (${refused} refused with ConstraintError, iff a bound passes ${MAX_BOUND} bytes) over ${docs.length} documents with keys up to ${MAX} bytes, memtable and run file`);
