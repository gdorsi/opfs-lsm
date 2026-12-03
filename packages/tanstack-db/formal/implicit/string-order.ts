/**
 * The differential half of string-order.py: docstore's `compareStrings`, read
 * through `atOrBefore`, against UTF-8 byte order (S1) and, when one side has
 * no unit from U+D800 up, against UTF-16 unit order (S2). It also checks that
 * docstore's where.ts and plan.ts still hold the rule the z3 model encodes.
 *
 * Exhaustive over every pair of strings of one or two code points from a set
 * of 21 boundary code points (462 strings, 213,444 pairs), then IMPLICIT_STRING_RUNS
 * (default 200,000) random pairs per property, seed IMPLICIT_STRING_SEED.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { comparesAsUtf16 } from "../../src/plan.ts";
import { atOrBefore, type Boundary } from "../../src/read.ts";

const source = (file: string) => readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
for (const [file, line] of [
  ["../docstore/src/where.ts", "if (x >= 0xd800 && y >= 0xd800) {"],
  ["../docstore/src/where.ts", "x += x >= 0xe000 ? -0x800 : 0x2000;"],
  ["../docstore/src/where.ts", "y += y >= 0xe000 ? -0x800 : 0x2000;"],
  ["../docstore/src/where.ts", "return a.length - b.length;"],
  ["src/plan.ts", "!/[\\uD800-\\uFFFF]/.test(s)"],
] as const) {
  assert.ok(source(file).includes(line), `${file} no longer holds the line string-order.py models: ${line}`);
}

const order = (reverse: boolean): Boundary["order"] => ({ path: "v", segments: ["v"], reverse, nulls: "first", lexical: true });

/** The sign of docstore's `compareStrings(x, y)`, from `atOrBefore` in both directions. */
function compareStrings(x: string, y: string): number {
  const le = atOrBefore({ id: "i", v: x }, { order: order(false), value: y });
  const ge = atOrBefore({ id: "i", v: x }, { order: order(true), value: y });
  return le && ge ? 0 : le ? -1 : 1;
}

const sign = (n: number) => (n < 0 ? -1 : n > 0 ? 1 : 0);
const utf8 = (s: string) => Buffer.from(s, "utf8");
const byUtf8 = (x: string, y: string) => sign(Buffer.compare(utf8(x), utf8(y)));
const byUtf16 = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);

function show(s: string): string {
  return [...s].map((c) => `U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}`).join(" ");
}

function s1(x: string, y: string): void {
  const got = compareStrings(x, y);
  const want = byUtf8(x, y);
  if (got !== want) {
    console.error(`S1 violated: compareStrings(${show(x)}, ${show(y)}) = ${got}, UTF-8 order says ${want}`);
    process.exit(1);
  }
}

function s2(safe: string, other: string): void {
  for (const [x, y] of [[safe, other], [other, safe]] as const) {
    const got = compareStrings(x, y);
    const want = byUtf16(x, y);
    if (got !== want) {
      console.error(`S2 violated: compareStrings(${show(x)}, ${show(y)}) = ${got}, UTF-16 order says ${want}`);
      process.exit(1);
    }
  }
}

const BOUNDARY = [0, 1, 0x7f, 0x80, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xf8ff, 0xfffd, 0xffff, 0x10000, 0x103ff, 0x10400, 0x1f600, 0xeffff, 0xfffff, 0x100000, 0x10fbff, 0x10fc00, 0x10ffff];
const one = BOUNDARY.map((c) => String.fromCodePoint(c));
const strings = [...one, ...one.flatMap((a) => one.map((b) => a + b))];
let pairs = 0;
for (const x of strings) {
  for (const y of strings) {
    s1(x, y);
    if (comparesAsUtf16(x)) s2(x, y);
    pairs++;
  }
}

const runs = Number(process.env.IMPLICIT_STRING_RUNS ?? 200_000);
const seed = Number(process.env.IMPLICIT_STRING_SEED ?? 20261129);
const wellFormed = fc.string({ unit: "binary", maxLength: 6 });
const shared = fc.tuple(wellFormed, wellFormed, wellFormed).map(([p, a, b]) => [p + a, p + b] as const);
fc.assert(
  fc.property(fc.oneof(fc.tuple(wellFormed, wellFormed), shared), ([x, y]) => s1(x, y)),
  { numRuns: runs, seed },
);
const safeUnit = fc.integer({ min: 0, max: 0xd7ff }).map((u) => String.fromCharCode(u));
const safe = fc.array(safeUnit, { maxLength: 6 }).map((us) => us.join(""));
// Any UTF-16 units, lone surrogates included: TanStack compares whatever strings it holds.
const anyUnits = fc.array(fc.integer({ min: 0, max: 0xffff }).map((u) => String.fromCharCode(u)), { maxLength: 6 }).map((us) => us.join(""));
fc.assert(
  fc.property(fc.oneof(fc.tuple(safe, anyUnits), fc.tuple(safe, anyUnits).map(([s, t]) => [s, s.slice(0, 2) + t] as const)), ([s, t]) => s2(s, t)),
  { numRuns: runs, seed },
);
fc.assert(
  fc.property(anyUnits, (s) => comparesAsUtf16(s) === Array.from({ length: s.length }, (_, i) => s.charCodeAt(i)).every((u) => u < 0xd800)),
  { numRuns: runs, seed },
);
console.log(`S1, S2 differential: VERIFIED over ${pairs} boundary pairs, HOLDS over ${runs} random pairs each, seed ${seed}`);
