/**
 * IMP-UTF8, differential half (the proof is utf8.py). Runs the real code:
 * 1. The step model of utf8.py equals TextEncoder on every single UTF-16
 *    unit and on every high/low surrogate pair (exhaustive, 65,536 + 1,048,576).
 * 2. utf8Bytes and withUtf8 equal TextEncoder on those strings and on 20,000
 *    random strings of 0 to 1,100 units, the 64-unit ASCII loop and the
 *    1,024-unit scratch both crossed, and on 1,024 three-byte units, which
 *    fill the 3,072-byte scratch exactly.
 * 3. parseId refuses a well-formed id iff its UTF-8 passes 1,024 bytes.
 * 4. docEncoder gives each document the bytes TextEncoder gives its JSON and
 *    the object JSON.parse gives it, over 2,000 batches that cross the 64 KiB
 *    chunk, with astral characters and lone surrogates in keys and values.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/utf8.ts [SEED]
 */
import fc from "fast-check";
import { docEncoder } from "../../src/derive.js";
import { parseId, utf8Bytes, withUtf8, type DocId } from "../../src/keys.js";

const SEED = Number(process.argv[2] ?? 20261129);
const utf8 = new TextEncoder();
const PREFIX = Uint8Array.of(0x64, 1, 2, 0);
let failures = 0;
const eq = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
function expect(ok: boolean, what: string, input: unknown): void {
  if (ok) return;
  console.error(`VIOLATION ${what}: ${JSON.stringify(input)}`);
  if (++failures > 5) process.exit(1);
}

/** utf8.py's step: the bytes of the code point that starts at unit u, v the next unit or undefined. */
function stepBytes(u: number, v: number | undefined): number[] {
  const pair = u >= 0xd800 && u <= 0xdbff && v !== undefined && v >= 0xdc00 && v <= 0xdfff;
  const cp = pair ? 0x10000 + ((u - 0xd800) << 10) + (v! - 0xdc00) : u >= 0xd800 && u <= 0xdfff ? 0xfffd : u;
  if (cp < 0x80) return [cp];
  if (cp < 0x800) return [0xc0 | (cp >> 6), 0x80 | (cp & 0x3f)];
  if (cp < 0x10000) return [0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
  return [0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f)];
}

function checkString(s: string): void {
  const want = utf8.encode(s);
  expect(eq(utf8Bytes(s), want), "utf8Bytes is TextEncoder", s);
  const row = withUtf8(PREFIX, s as DocId);
  expect(eq(row.subarray(0, 4), PREFIX) && eq(row.subarray(4), want), "withUtf8 is prefix ++ TextEncoder", s);
}

const t0 = performance.now();
for (let u = 0; u < 0x10000; u++) {
  const s = String.fromCharCode(u);
  expect(eq(utf8.encode(s), Uint8Array.from(stepBytes(u, undefined))), "the step model is TextEncoder on one unit", u);
  checkString(s);
  checkString(`ab${s}`);
}
for (let hi = 0xd800; hi <= 0xdbff; hi++) {
  for (let lo = 0xdc00; lo <= 0xdfff; lo++) {
    const s = String.fromCharCode(hi, lo);
    const got = utf8.encode(s);
    const want = stepBytes(hi, lo);
    if (got.length !== 4 || got.some((b, i) => b !== want[i])) expect(false, "the step model is TextEncoder on a pair", [hi, lo]);
    if ((lo & 0x3f) === 0) checkString(s);
  }
}
const pairs = performance.now();

const unit = fc.oneof(
  fc.constantFrom("a", "\0", "é", "ࠀ", "￿", "😀", "\ud800", "\udc00", "\u{10ffff}"),
  fc.string({ unit: "binary", maxLength: 1 }),
);
const long = fc.array(unit, { maxLength: 1100 }).map((us) => us.join(""));
fc.assert(
  fc.property(fc.oneof(long, fc.string({ unit: "grapheme-ascii", minLength: 60, maxLength: 70 }), fc.constantFrom("ࠀ".repeat(1024), "ࠀ".repeat(1025), "😀".repeat(512), "a".repeat(1025)), fc.string({ unit: "binary", maxLength: 40 })), (s) => {
    checkString(s);
    if (s !== "" && s.isWellFormed()) {
      const refused = (() => {
        try {
          parseId(s);
          return false;
        } catch {
          return true;
        }
      })();
      expect(refused === utf8.encode(s).length > 1024, "parseId refuses iff the id passes 1024 UTF-8 bytes", s.length);
    }
  }),
  { numRuns: 20_000, seed: SEED },
);
const strings = performance.now();

const encode = docEncoder("d", undefined);
const text = fc.array(unit, { maxLength: 40 }).map((us) => us.join(""));
const doc = fc.record({ id: fc.string({ unit: "grapheme", minLength: 1, maxLength: 4 }), t: text, n: fc.double({ noNaN: true }), k: fc.dictionary(text, text, { maxKeys: 2 }) });
const big = fc.integer({ min: 0, max: 70_000 }).map((n) => ({ id: "big", pad: "x".repeat(n), t: "é😀\ud800" }));
fc.assert(
  fc.property(fc.array(fc.oneof({ weight: 8, arbitrary: doc }, { weight: 1, arbitrary: big }), { minLength: 1, maxLength: 40 }), (docs) => {
    const out = encode(docs);
    expect(out.length === docs.length, "one encoded document per input", docs.length);
    out.forEach((e, i) => {
      const text = JSON.stringify(docs[i]);
      expect(eq(e.bytes, utf8.encode(text)), "a document's bytes are the UTF-8 of its JSON", text.slice(0, 80));
      expect(JSON.stringify(e.doc) === JSON.stringify(JSON.parse(text)), "a document's object is JSON.parse of its JSON", text.slice(0, 80));
    });
  }),
  { numRuns: 2_000, seed: SEED },
);
if (failures > 0) process.exit(1);
const ms = (a: number, b: number) => `${((b - a) / 1000).toFixed(1)} s`;
console.log(`IMP-UTF8 differential: step model = TextEncoder on all 65,536 units and 1,048,576 pairs (${ms(t0, pairs)}); utf8Bytes, withUtf8, parseId on 20,000 strings (${ms(pairs, strings)}); docEncoder on 2,000 batches (${ms(strings, performance.now())}), seed ${SEED}`);
