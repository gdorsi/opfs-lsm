/**
 * IMP-CURSOR and IMP-PAST, differential half (the proof of `past` is past.py).
 * Runs the real scanPlan and encodeCursor:
 * 1. Round trip: a page resumes exactly after its cursor's key. For every
 *    row key rowPrefix ++ s, s of 0 to 2 bytes not starting with FF
 *    (exhaustive, 65,536 keys), and 3,000 random s up to 8,188 bytes, the
 *    forward range starts at key ++ 00 and the reverse one ends at key.
 * 2. At the key limit (8,192 bytes), the bound equals past.py's algorithm
 *    and keeps k < bound <=> k <= key for the keys next to it, for cursors of
 *    8,190 to 9,000 bytes ending in runs of FF, forward and back.
 * 3. A list in `eq` whose values encode to different lengths: from a cursor
 *    of the shorter run, the longer run resumes at past(its head ++ the
 *    cursor's tail), a key that passes the limit, cut by past.py's algorithm.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/cursor.ts [SEED]
 */
import fc from "fast-check";
import { encodeTuple } from "@opfs-lsm/kv/tuple";
import { compareBytes, encodeCursor, indexPrefix, rowPrefix, scanPlan, type CollectionId, type IndexId, type IndexTarget, type ScanTarget } from "../../src/keys.js";

const SEED = Number(process.argv[2] ?? 20261129);
const M = 8 * 1024;
const ROWS: ScanTarget = { kind: "rows", prefix: rowPrefix(1 as CollectionId) };
const show = (b: Uint8Array | undefined) => (b ? `${b.length}B …${Array.from(b.subarray(-6)).join(",")}` : String(b));
const fail = (what: string, ctx: unknown): never => {
  console.error(`VIOLATION ${what}: ${JSON.stringify(ctx)}`);
  process.exit(1);
};
const eq = (a: Uint8Array, b: Uint8Array) => compareBytes(a, b) === 0;
const cat = (...parts: (Uint8Array | number[])[]) => Uint8Array.from(parts.flatMap((p) => Array.from(p)));

/** past.py's algorithm. */
function past(x: Uint8Array): Uint8Array {
  if (x.length < M) return cat(x, [0]);
  const p = x.slice(0, M);
  let e = M;
  while (p[e - 1] === 0xff) e--;
  p[e - 1]!++;
  return p.subarray(0, e);
}

function rangeOf(target: ScanTarget, q: object) {
  return scanPlan(target, q).ranges.map((r) => r.range);
}

/** The keys next to `b` that a store could hold: its cuts, and each cut with its last byte one up or down. */
function neighbours(b: Uint8Array, x: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (const src of [b, x]) {
    for (const n of [src.length - 2, src.length - 1, src.length, M - 1, M]) {
      if (n <= 0 || n > Math.min(M, src.length)) continue;
      const k = src.slice(0, n);
      out.push(k);
      if (k[n - 1]! < 0xff) out.push(cat(k.subarray(0, n - 1), [k[n - 1]! + 1]));
      if (k[n - 1]! > 0) out.push(cat(k.subarray(0, n - 1), [k[n - 1]! - 1]));
      if (n < M) out.push(cat(k, [0]), cat(k, [0xff]));
    }
  }
  return out.filter((k) => k.length <= M);
}

function checkBound(what: string, bound: Uint8Array, x: Uint8Array, inclusive: boolean): void {
  if (bound.length > M) fail(`${what}: a bound passes kv's key limit`, show(bound));
  for (const k of neighbours(bound, x)) {
    const below = compareBytes(k, bound) < 0;
    const want = inclusive ? compareBytes(k, x) <= 0 : compareBytes(k, x) < 0;
    if (below !== want) fail(`${what}: k < bound must be k ${inclusive ? "<=" : "<"} cursor`, { k: show(k), bound: show(bound), x: show(x) });
  }
}

const t0 = performance.now();
let cursors = 0;
const rowKey = (s: Uint8Array) => cat(ROWS.prefix, s);
const roundTrip = (s: Uint8Array) => {
  const key = rowKey(s);
  const after = encodeCursor(key);
  const [fwd] = rangeOf(ROWS, { after });
  if (!eq(fwd!.start!, past(key))) fail("forward resumes right after the cursor", { s: Array.from(s.subarray(0, 8)), start: show(fwd!.start) });
  const [back] = rangeOf(ROWS, { after, reverse: true });
  const wantEnd = key.length > M ? past(key) : key;
  if (!eq(back!.endExclusive!, wantEnd)) fail("reverse ends right before the cursor", { s: Array.from(s.subarray(0, 8)), end: show(back!.endExclusive) });
  cursors++;
};
roundTrip(new Uint8Array(0));
for (let a = 0; a < 0xff; a++) {
  roundTrip(Uint8Array.of(a));
  for (let b = 0; b < 0x100; b++) roundTrip(Uint8Array.of(a, b));
}
fc.assert(
  fc.property(fc.uint8Array({ minLength: 1, maxLength: M - 4 }).filter((s) => s[0] !== 0xff), (s) => roundTrip(s)),
  { numRuns: 3_000, seed: SEED },
);
const trips = performance.now();

for (const total of [M - 2, M - 1, M, M + 1, M + 2, M + 40, 9000]) {
  for (const tail of [[], [0xff], [0xff, 0xff], [0xfe, 0xff, 0xff], [0x00], [0x00, 0xff]]) {
    const fill = total - ROWS.prefix.length - tail.length;
    if (fill < 1) continue;
    const key = rowKey(cat(new Uint8Array(fill).fill(0x61), tail));
    const after = encodeCursor(key);
    const [fwd] = rangeOf(ROWS, { after });
    if (!eq(fwd!.start!, past(key))) fail("at the limit, forward is past.py's bound", { total, tail, start: show(fwd!.start) });
    checkBound(`forward from a ${total}-byte cursor`, fwd!.start!, key, true);
    const [back] = rangeOf(ROWS, { after, reverse: true });
    checkBound(`reverse from a ${total}-byte cursor`, back!.endExclusive!, key, false);
    cursors += 2;
  }
}

// A list in eq whose values encode to 3 and 7 bytes: a cursor of the short run, sized to the limit.
const target: IndexTarget = { kind: "sorted", by: ["a", "b"], unique: false, prefix: indexPrefix(1 as CollectionId, 1 as IndexId), rowPrefix: ROWS.prefix };
for (const fill of [M - 30, M - 16, M - 15, M - 14, M - 12]) {
  const head = encodeTuple(["x"], target.prefix);
  const longHead = encodeTuple(["xxxxx"], target.prefix);
  const key = encodeTuple(["b".repeat(fill)], head, new TextEncoder().encode("id"));
  if (key.length > M) continue;
  const tail = key.subarray(head.length);
  for (const reverse of [false, true]) {
    const ranges = rangeOf(target, { eq: [["x", "xxxxx"]], after: encodeCursor(key), ...(reverse ? { reverse } : {}) });
    const at = cat(longHead, tail);
    const want = reverse ? (at.length > M ? past(at) : at) : past(at);
    const long = ranges.find((r) => compareBytes(reverse ? r.start! : r.endExclusive!, reverse ? longHead : longHead) >= 0 && hasHead(r, longHead));
    if (!long) continue;
    const got = reverse ? long.endExclusive! : long.start!;
    if (!eq(got, want)) fail("the longer run resumes at past(its head ++ the cursor's tail)", { fill, reverse, got: show(got), want: show(want) });
    checkBound(`the longer run, ${at.length}-byte resume key, ${reverse ? "reverse" : "forward"}`, got, at, !reverse);
    cursors++;
  }
}
function hasHead(r: { start?: Uint8Array }, head: Uint8Array): boolean {
  return r.start !== undefined && r.start.length >= head.length && eq(r.start.subarray(0, head.length), head);
}
console.log(`IMP-CURSOR/IMP-PAST differential: ${cursors} cursors (${((trips - t0) / 1000).toFixed(1)} s round trips), seed ${SEED}`);
