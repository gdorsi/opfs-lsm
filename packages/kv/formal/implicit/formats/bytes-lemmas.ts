/**
 * The byte helpers of src/bytes.ts that other code leans on, real code,
 * exhaustive over small alphabets and lengths. Each claim depends on a byte
 * only through its order and whether it is 00 or FF, which the alphabets
 * hold.
 *
 * B-SUCC    successor(p) is undefined exactly when p is all FF (or empty),
 *           and otherwise [p, successor(p)) holds exactly the keys that start
 *           with p; undefined means [p, end of keys) does (prefixBound)
 * B-SHARED  two keys inside [start, end) agree on their first
 *           sharedPrefix(start, end) bytes, so compareBytes from there is
 *           compareBytes from 0 (read.ts boundsPrefix)
 * B-CONTAINS containsAll is the naive substring test (a scan's valueContains
 *           on memtable rows)
 * B-POOL    a pooled copy equals its source when made and after any later
 *           copies, a copy over 64 bytes starts at a multiple of 8, and two
 *           live copies never share a byte
 *
 *   npx tsx formal/implicit/formats/bytes-lemmas.ts
 */
import fc from "fast-check";
import { compareBytes, containsAll, pooledCopier, sharedPrefix, successor } from "../../../src/bytes.js";
import { fail, hex, holds, pass, sign } from "./lib.ts";

function allStrings(alphabet: readonly number[], maxLen: number): Uint8Array[] {
  const out: Uint8Array[] = [new Uint8Array(0)];
  let layer: number[][] = [[]];
  for (let len = 1; len <= maxLen; len++) {
    layer = layer.flatMap((s) => alphabet.map((b) => [...s, b]));
    out.push(...layer.map((s) => Uint8Array.from(s)));
  }
  return out;
}

const startsWith = (k: Uint8Array, p: Uint8Array): boolean => k.length >= p.length && p.every((b, i) => k[i] === b);

{
  const prefixes = allStrings([0x00, 0x01, 0x7f, 0xfe, 0xff], 4);
  const keys = allStrings([0x00, 0x01, 0x7f, 0xfe, 0xff], 5);
  for (const p of prefixes) {
    const s = successor(p);
    const allFF = p.every((b) => b === 0xff);
    if ((s === undefined) !== allFF) fail("B-SUCC: undefined for a prefix that is not all FF, or the reverse", { p: hex(p), s });
    for (const k of keys) {
      const inside = compareBytes(k, p) >= 0 && (s === undefined || compareBytes(k, s) < 0);
      if (inside !== startsWith(k, p)) fail("B-SUCC: the bounds and the prefix disagree", { p: hex(p), succ: s && hex(s), k: hex(k), inside });
    }
  }
  pass(`B-SUCC (exhaustive, ${prefixes.length} prefixes of up to 4 bytes x ${keys.length} keys of up to 5, over 00 01 7f fe ff)`);
}

{
  const keys = allStrings([0x00, 0x01, 0xff], 3);
  let pairs = 0;
  for (const start of keys) {
    for (const end of keys) {
      if (compareBytes(start, end) >= 0) continue;
      const from = sharedPrefix(start, end);
      const inside = keys.filter((k) => compareBytes(k, start) >= 0 && compareBytes(k, end) < 0);
      for (const a of inside) {
        for (const b of inside) {
          if (sign(compareBytes(a, b, from)) !== sign(compareBytes(a, b))) {
            fail("B-SHARED: compareBytes from the bounds' shared prefix is not compareBytes from 0", { start: hex(start), end: hex(end), a: hex(a), b: hex(b), from });
          }
          pairs++;
        }
      }
    }
  }
  pass(`B-SHARED (exhaustive, ${pairs} key pairs over every bound pair, keys of up to 3 bytes over 00 01 ff)`);
}

{
  const hays = allStrings([0, 1, 2], 6);
  const needles = allStrings([0, 1, 2], 3);
  const naive = (h: Uint8Array, n: Uint8Array): boolean => {
    for (let i = 0; i + n.length <= h.length; i++) if (n.every((b, j) => h[i + j] === b)) return true;
    return false;
  };
  for (const h of hays) {
    for (const n of needles) {
      if (containsAll(h, [n]) !== naive(h, n)) fail("B-CONTAINS", { hay: hex(h), needle: hex(n) });
      for (const m of [needles[1]!, needles[5]!]) {
        if (containsAll(h, [n, m]) !== (naive(h, n) && naive(h, m))) fail("B-CONTAINS (two needles)", { hay: hex(h), n: hex(n), m: hex(m) });
      }
    }
  }
  pass(`B-CONTAINS (exhaustive, ${hays.length} values of up to 6 bytes x ${needles.length} needles of up to 3, over 00 01 02)`);
}

holds(
  "B-POOL",
  fc.array(fc.oneof(fc.integer({ min: 0, max: 70 }), fc.integer({ min: 60, max: 1100 }), fc.constantFrom(64, 65, 1024, 1025, 4096)), { minLength: 1, maxLength: 60 }),
  10_000,
  (lengths) => {
    const copy = pooledCopier();
    const made: { src: Uint8Array; out: Uint8Array }[] = [];
    let fill = 1;
    for (const n of lengths) {
      const src = Uint8Array.from({ length: n }, () => (fill = (fill * 31 + 7) & 0xff));
      const out = copy(src);
      if (hex(out) !== hex(src)) return `copy of ${n} bytes differs from its source`;
      if (n > 64 && out.byteOffset % 8 !== 0) return `copy of ${n} bytes starts at ${out.byteOffset}`;
      made.push({ src, out });
    }
    for (const { src, out } of made) if (hex(out) !== hex(src)) return `a later copy overwrote one of ${src.length} bytes`;
    return undefined;
  },
);
