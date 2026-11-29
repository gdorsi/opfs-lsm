/**
 * EN1. The engine orders keys with its own compareBytes (merge heap, writer
 * order check, marks) and splits them with commonPrefix (block prefix,
 * separators). The TypeScript reader orders keys with src/bytes.ts. They
 * must be the same order, or a run the engine writes is out of order for
 * the reader. z3 proves the 8-byte step (en1-compare.py); this runs the
 * engine's functions against src/bytes.ts compareBytes and a bytewise LCP:
 *
 * - exhaustive: every pair (a, b) where b is a with one byte raised or
 *   lowered, or a cut or extended by one byte, for |a| <= 24 and every
 *   start offset 0..7 of each side (every first-difference position against
 *   every 8-byte boundary);
 * - property: 200k random pairs, lengths 0..40, seed 0x5eed.
 *
 *   npx tsx formal/implicit/engine/en1-compare.ts
 */
import { compareBytes } from "../../../src/bytes.js";
import { engineHarness, fail, proveWithZ3 } from "./harness.ts";

proveWithZ3("en1-compare.py");

const h = await engineHarness();
const AREA = 256;
const base = h.input_ptr(2 * AREA);
const mem = () => new Uint8Array(h.memory.buffer);
const sign = (n: number) => Math.sign(n);
const lcp = (a: Uint8Array, b: Uint8Array) => {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
};

let cases = 0;
function check(a: Uint8Array, b: Uint8Array, oa: number, ob: number): void {
  const pa = base + oa;
  const pb = base + AREA + ob;
  mem().set(a, pa);
  mem().set(b, pb);
  const got = sign(h.h_compare(pa, a.length, pb, b.length));
  const want = sign(compareBytes(a, b));
  const gotP = h.h_common(pa, a.length, pb, b.length) >>> 0;
  if (got !== want || gotP !== lcp(a, b)) fail("en1 compareBytes/commonPrefix disagree with bytewise", { a, b, oa, ob, got, want, gotP, wantP: lcp(a, b) });
  cases++;
}

let seed = 0x5eed;
const rand = () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32);
const bytes = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(rand() * 256));

for (let len = 0; len <= 24; len++) {
  const a = bytes(len);
  const variants: Uint8Array[] = [a.slice(0, Math.max(0, len - 1)), Uint8Array.of(...a, 0), Uint8Array.of(...a, 255), a.slice()];
  for (let p = 0; p < len; p++) {
    for (const d of [1, 255]) {
      const b = a.slice();
      b[p] = (b[p]! + d) & 0xff;
      variants.push(b);
    }
  }
  for (const b of variants) {
    for (let oa = 0; oa < 8; oa++) {
      for (let ob = 0; ob < 8; ob++) {
        check(a, b, oa, ob);
        check(b, a, ob, oa);
      }
    }
  }
}
const exhaustive = cases;
for (let i = 0; i < 200_000; i++) {
  const small = rand() < 0.5;
  const pick = () => (small ? Uint8Array.from({ length: Math.floor(rand() * 41) }, () => [0, 1, 0x7f, 0x80, 0xff][Math.floor(rand() * 5)]!) : bytes(Math.floor(rand() * 41)));
  const a = pick();
  const b = rand() < 0.3 ? Uint8Array.of(...a.slice(0, Math.floor(rand() * (a.length + 1))), ...pick().slice(0, 3)) : pick();
  check(a, b, Math.floor(rand() * 8), Math.floor(rand() * 8));
}
console.log(`en1 ok: ${exhaustive} exhaustive pairs and ${cases - exhaustive} random pairs (seed 0x5eed) agree with src/bytes.ts and a bytewise LCP`);
