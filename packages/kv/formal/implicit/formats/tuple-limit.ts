/**
 * The two tuple.ts changes since add454c8, real code.
 *
 * T-LIM-END    tupleBounds(p) ends at p ++ FF below the 8 KiB limit, and at
 *              successor(p) for a p of exactly 8192 bytes that is not all FF;
 *              that end is at most 8192 bytes, so checkKey takes both bounds
 *              (the all-FF p is cex-tuple-bounds-ff.ts)
 * T-LIM-SAME   for such a p, a key of at most 8192 bytes is inside
 *              tupleBounds(p) exactly when it is inside [p, p ++ FF), the
 *              bounds every shorter prefix gets: only p itself is
 * T-APPEND     decodeTuple(key, count, from, values) pushes onto `values`
 *              itself, keeps what it held, and adds the fields and the end
 *              that decodeTuple(key, count, from) gives, for every count
 *
 * T-LIM-* over prefixes of 8191 to 8193 bytes whose last bytes run every
 * pattern of {00, 01, 7F, FE, FF} up to 3 bytes over a body of 00, 7F or FF,
 * plus 8 KiB keys encodeTuple writes, each probed with its neighbours (one
 * byte off at each of the last 4 places, cut, extended, its successor), and
 * 2000 random 8 KiB keys per run. B-SUCC (bytes-lemmas.ts) gives
 * [p, successor(p)) as the keys that start with p.
 *
 *   npx tsx formal/implicit/formats/tuple-limit.ts
 */
import fc from "fast-check";
import { compareBytes, successor } from "../../../src/bytes.js";
import { checkKey } from "../../../src/check.js";
import { decodeTuple, encodeTuple, tupleBounds, type TupleValue } from "../../../src/tuple.js";
import { fail, hex, holds, pass } from "./lib.ts";

const LIMIT = 8192;
const TAIL_BYTES = [0x00, 0x01, 0x7f, 0xfe, 0xff];

const short = (b: Uint8Array) => (b.length > 12 ? `${b.length} bytes ..${hex(b.subarray(b.length - 6))}` : hex(b));
const withEnd = (p: Uint8Array, tail: readonly number[]) => Uint8Array.from([...p.subarray(0, p.length - tail.length), ...tail]);
const plusFF = (p: Uint8Array) => Uint8Array.from([...p, 0xff]);
const inside = (k: Uint8Array, start: Uint8Array, end: Uint8Array) => compareBytes(k, start) >= 0 && compareBytes(k, end) < 0;
const accepted = (k: Uint8Array) => {
  try {
    checkKey(k);
    return true;
  } catch {
    return false;
  }
};

function prefixes(): Uint8Array[] {
  const out: Uint8Array[] = [];
  const tails: number[][] = [[]];
  for (let n = 1; n <= 3; n++) for (const t of tails.filter((x) => x.length === n - 1)) for (const b of TAIL_BYTES) tails.push([...t, b]);
  for (const length of [LIMIT - 1, LIMIT, LIMIT + 1]) {
    for (const body of [0x00, 0x7f, 0xff]) {
      const base = new Uint8Array(length).fill(body);
      for (const t of tails) out.push(withEnd(base, t));
    }
  }
  out.push(encodeTuple(["x".repeat(LIMIT - 2)]), encodeTuple([-1.5], new Uint8Array(LIMIT - 9).fill(0xff)), encodeTuple(["a\0"], new Uint8Array(LIMIT - 5).fill(0x05)));
  return out;
}

function neighbours(p: Uint8Array): Uint8Array[] {
  const out = [p, p.subarray(0, p.length - 1), Uint8Array.from([...p, 0x00]), plusFF(p)];
  const s = successor(p);
  if (s) out.push(s, Uint8Array.from([...s, 0x00]));
  for (let back = 1; back <= 4; back++) {
    const i = p.length - back;
    for (const d of [-1, 1]) {
      const v = p[i]! + d;
      if (v < 0 || v > 0xff) continue;
      const q = p.slice();
      q[i] = v;
      out.push(q);
    }
  }
  return out;
}

function checkPrefix(p: Uint8Array, probes: readonly Uint8Array[]): string | undefined {
  const { start, endExclusive: end } = tupleBounds(p);
  if (compareBytes(start, p) !== 0) return `T-LIM-END: start of ${short(p)} is ${short(start)}`;
  const s = successor(p);
  const want = p.length === LIMIT && s ? s : plusFF(p);
  if (compareBytes(end, want) !== 0) return `T-LIM-END: end of ${short(p)} is ${short(end)}, want ${short(want)}`;
  if (p.length === LIMIT && s && !(accepted(start) && accepted(end))) return `T-LIM-END: checkKey refuses the bounds of ${short(p)}`;
  if (p.length !== LIMIT) return undefined;
  for (const k of probes) {
    if (k.length > LIMIT) continue;
    if (inside(k, start, end) !== inside(k, p, plusFF(p))) return `T-LIM-SAME: ${short(k)} is ${inside(k, start, end) ? "inside" : "outside"} tupleBounds(${short(p)})`;
  }
  return undefined;
}

let limited = 0;
let probed = 0;
for (const p of prefixes()) {
  const probes = neighbours(p);
  const why = checkPrefix(p, probes);
  if (why) fail(why, { prefix: short(p) });
  if (p.length === LIMIT && successor(p)) limited++;
  probed += probes.length;
}
pass(`T-LIM-END, T-LIM-SAME (exhaustive over the stated prefixes, ${limited} at the limit with an end, ${probed} probes)`);

const keyAt = fc.tuple(fc.uint8Array({ minLength: 1, maxLength: 16 }), fc.integer({ min: 0, max: 16 })).map(([tail, keep]) => tail.slice(0, Math.max(1, Math.min(tail.length, keep))));
holds(
  "T-LIM-SAME random 8 KiB keys near a prefix",
  fc.tuple(fc.constantFrom(...prefixes().filter((p) => p.length === LIMIT && successor(p))), fc.array(keyAt, { minLength: 1, maxLength: 20 })),
  2000,
  ([p, tails]) => checkPrefix(p, tails.map((t) => withEnd(p, [...t]))),
);

const VALUES: TupleValue[] = [null, false, true, 0, -1.5, 2 ** 53, "", "a", "\0", "é"];
const PRE: TupleValue[][] = [[], ["kept"], [1, null]];
let appended = 0;
for (const a of VALUES) {
  for (const b of [undefined, ...VALUES]) {
    const values = b === undefined ? [a] : [a, b];
    for (const raw of [new Uint8Array(0), Uint8Array.of(0x64, 0xff)]) {
      const key = encodeTuple(values, raw);
      for (let count = 0; count <= values.length; count++) {
        const alone = decodeTuple(key, count, raw.length);
        for (const pre of PRE) {
          const into = pre.slice();
          const out = decodeTuple(key, count, raw.length, into);
          const want = JSON.stringify([...pre, ...alone.values]);
          if (out.values !== into || JSON.stringify(out.values) !== want || out.end !== alone.end) {
            fail("T-APPEND", { values, raw: hex(raw), count, pre, got: out.values, end: out.end, want, wantEnd: alone.end });
          }
          appended++;
        }
      }
    }
  }
}
pass(`T-APPEND (exhaustive, ${appended} decodes: tuples of 1 to 2 of ${VALUES.length} values, 2 raw prefixes, every count, ${PRE.length} starting arrays)`);
