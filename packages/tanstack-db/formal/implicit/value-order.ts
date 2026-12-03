/**
 * V2. read.ts `compareOrder` with nulls first and no reverse, the order a
 * `first` read merges its ranges by and compares a boundary with, equals
 * docstore's index order: the kv tuple encoding of one value, compared as
 * bytes. Values are what an index can hold: null, booleans, finite numbers
 * (-0 is stored as 0: JSON writes it so, and a query value is mapped to 0),
 * and well-formed strings.
 *
 * Exhaustive over every pair of 59 boundary values (3,481 pairs), then
 * IMPLICIT_VALUE_RUNS (default 200,000) random pairs, seed IMPLICIT_VALUE_SEED.
 * value-order.py proves the number subtraction this relies on.
 */
import { encodeTuple } from "@opfs-lsm/kv/tuple";
import fc from "fast-check";
import { atOrBefore, type Boundary } from "../../src/read.ts";

type Value = null | boolean | number | string;
const ORDER: Boundary["order"] = { path: "v", segments: ["v"], reverse: false, nulls: "first", lexical: true };

const sign = (n: number) => (n < 0 ? -1 : n > 0 ? 1 : 0);

function indexOrder(x: Value, y: Value): number {
  const a = encodeTuple([x]);
  const b = encodeTuple([y]);
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return sign(a[i]! - b[i]!);
  return sign(a.length - b.length);
}

function check(x: Value, y: Value): void {
  // atOrBefore(x, y) is compareOrder(x, y) <= 0, read from both sides.
  const le = atOrBefore({ id: "i", v: x }, { order: ORDER, value: y });
  const ge = atOrBefore({ id: "i", v: y }, { order: ORDER, value: x });
  const want = indexOrder(x, y);
  if (le !== want <= 0 || ge !== want >= 0) {
    console.error(`V2 violated: compareOrder(${JSON.stringify(x)}, ${JSON.stringify(y)}) gives <= ${le}, >= ${ge}; index order says ${want}`);
    process.exit(1);
  }
}

const NUMBERS = [
  -Number.MAX_VALUE, -1e308, -1e21, -(2 ** 53) - 2, -(2 ** 53), -(2 ** 53) + 1, -1, -0.5, -0.1, -2.2250738585072014e-308, -5e-324,
  0, 5e-324, 1e-323, 2.2250738585072009e-308, 2.2250738585072014e-308, 1e-300, 0.1, 0.2, 0.30000000000000004, 0.5, 1, 1 + Number.EPSILON,
  2, 2 ** 31 - 1, 2 ** 31, 2 ** 32, 2 ** 53 - 1, 2 ** 53, 2 ** 53 + 2, 1e21, 1e308, Number.MAX_VALUE,
];
const STRINGS = ["", "\u0000", "\u0000\u0000", "a", "a\u0000", "ab", "b", "\u007f", "\u0080", "é", "߿", "ࠀ", "퟿", "", "￿", "\u{10000}", "\u{1F600}", "\u{10FFFF}", "\u{1F600}a", "Ａ", "10", "9", "x".repeat(300)];
const BOUNDARY: Value[] = [null, false, true, ...NUMBERS, ...STRINGS];
for (const x of BOUNDARY) for (const y of BOUNDARY) check(x, y);

const runs = Number(process.env.IMPLICIT_VALUE_RUNS ?? 200_000);
const seed = Number(process.env.IMPLICIT_VALUE_SEED ?? 20261129);
const value: fc.Arbitrary<Value> = fc.oneof(
  fc.constant(null),
  fc.boolean(),
  fc.double({ noNaN: true, noDefaultInfinity: true }).map((n) => (n === 0 ? 0 : n)),
  fc.tuple(fc.integer(), fc.integer({ min: -60, max: 60 })).map(([n, e]) => n * 2 ** e),
  fc.string({ unit: "binary", maxLength: 6 }),
);
fc.assert(
  fc.property(value, value, (x, y) => check(x, y)),
  { numRuns: runs, seed },
);
console.log(`V2 differential: VERIFIED over ${BOUNDARY.length ** 2} boundary pairs, HOLDS over ${runs} random pairs, seed ${seed}`);
