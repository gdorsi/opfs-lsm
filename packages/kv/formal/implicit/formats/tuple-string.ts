/**
 * The string field of `encodeTuple`, per code point over the whole domain
 * (every Unicode scalar value, 1,112,064 of them), through the real encoder:
 * `g(c)` is the body of `encodeTuple([String.fromCodePoint(c)])`, between
 * the tag 05 and the terminator 00.
 *
 * T-STR-ORDER   c < d  =>  g(c) < g(d) bytewise
 * T-STR-PREFIX  no g(c) is a proper prefix of another g(d)
 * T-STR-TERM    g(c) starts above 00 for c != 0, and g(0) is 00 FF: so the
 *               terminator 00 followed by anything but FF sorts below every
 *               code point
 * T-STR-NOFF    no g(c) holds 00 or FF, but g(0), which is exactly 00 FF:
 *               inside a body a 00 is always the escape
 * T-STR-INV     decodeTuple gives the string back, every scalar value
 * T-STR-CAT     the body of a string is the bodies of its code points back
 *               to back, on every route the encoder takes (ASCII loop,
 *               TextEncoder, the escape shift)
 * T-ASCII       asciiAt(b, from, to) is defined exactly when the span is at
 *               most 64 bytes, each 01..7F, and then it is the UTF-8 decode of
 *               the span (docstore reads ids with it, TextDecoder otherwise)
 *
 * With these, the order of two string fields followed by a byte that is not
 * FF (a tag, a tail byte, or nothing) is the code point order of the
 * strings: the report gives the induction.
 *
 *   npx tsx formal/implicit/formats/tuple-string.ts
 */
import fc from "fast-check";
import { compareBytes } from "../../../src/bytes.js";
import { asciiAt, decodeTuple, encodeTuple } from "../../../src/tuple.js";
import { fail, hex, holds, pass } from "./lib.ts";

const isScalar = (c: number): boolean => c < 0xd800 || c > 0xdfff;

/** `g(c)` for every scalar value, a copy each. */
const g = new Map<number, Uint8Array>();
let prev: { c: number; body: Uint8Array } | undefined;
let count = 0;
for (let c = 0; c <= 0x10ffff; c++) {
  if (!isScalar(c)) continue;
  const s = String.fromCodePoint(c);
  const key = encodeTuple([s]);
  if (key[0] !== 0x05 || key[key.length - 1] !== 0x00) fail("a string field is not 05 .. 00", { c, key: hex(key) });
  const body = key.slice(1, key.length - 1);
  g.set(c, body);
  count++;

  if (c === 0) {
    if (hex(body) !== "00 ff") fail("T-STR-TERM: U+0000 is not 00 FF", { c, body: hex(body) });
  } else {
    if (body[0] === 0) fail("T-STR-TERM: a code point starts with 00", { c, body: hex(body) });
    if (body.includes(0) || body.includes(0xff)) fail("T-STR-NOFF: a code point holds 00 or FF", { c, body: hex(body) });
  }
  if (prev) {
    if (compareBytes(prev.body, body) >= 0) fail("T-STR-ORDER: bytes do not follow code points", { c: prev.c, d: c, gc: hex(prev.body), gd: hex(body) });
    // In a sorted list, a string that prefixes a later one prefixes the next one.
    if (prev.body.length <= body.length && prev.body.every((b, i) => body[i] === b)) {
      fail("T-STR-PREFIX: one code point's bytes start another's", { c: prev.c, d: c });
    }
  }
  const back = decodeTuple(key);
  if (back.values.length !== 1 || back.values[0] !== s || back.end !== key.length) fail("T-STR-INV: decode is not the inverse", { c, back });
  prev = { c, body };
}
if (count !== 1_112_064) fail("not every scalar value was visited", { count });
pass(`T-STR-ORDER, T-STR-PREFIX, T-STR-TERM, T-STR-NOFF, T-STR-INV (exhaustive, all ${count} scalar values)`);

function concatBodies(s: string): number[] {
  const out: number[] = [];
  for (const ch of s) out.push(...g.get(ch.codePointAt(0)!)!);
  return out;
}

function catHolds(s: string): string | undefined {
  const key = encodeTuple([s, s]);
  const body = concatBodies(s);
  const want = [0x05, ...body, 0x00, 0x05, ...body, 0x00];
  if (hex(key) !== hex(want)) return `encodeTuple(${JSON.stringify(s)}) is not its code points back to back`;
  const back = decodeTuple(key).values;
  return back[0] === s && back[1] === s ? undefined : `decode of ${JSON.stringify(s)} gave ${JSON.stringify(back)}`;
}

// Exhaustive: every string of up to 3 code points over boundary code points,
// alone and after 0..2 and 61..64 ASCII units, where the encoder switches route.
const boundary = [0x00, 0x01, 0x04, 0x05, 0x61, 0x7f, 0x80, 0xff, 0x7ff, 0x800, 0xd7ff, 0xe000, 0xfeff, 0xffff, 0x10000, 0x10ffff];
const pads = ["", "x", "xx", "x".repeat(61), "x".repeat(62), "x".repeat(63), "x".repeat(64), "\0".repeat(62)];
let cat = 0;
const strings: string[] = [""];
for (let len = 1; len <= 3; len++) {
  const next: string[] = [];
  for (const s of strings.filter((t) => [...t].length === len - 1)) for (const c of boundary) next.push(s + String.fromCodePoint(c));
  strings.push(...next);
}
for (const pad of pads) {
  for (const s of strings) {
    const why = catHolds(pad + s);
    if (why) fail(`T-STR-CAT: ${why}`, { pad: pad.length, s });
    cat++;
  }
}
pass(`T-STR-CAT (exhaustive, ${cat} strings: up to 3 of ${boundary.length} boundary code points after ${pads.length} paddings)`);

const unit = fc.oneof(
  { weight: 8, arbitrary: fc.integer({ min: 0, max: 0x7f }) },
  { weight: 2, arbitrary: fc.integer({ min: 0x80, max: 0x10ffff }).filter(isScalar) },
  { weight: 1, arbitrary: fc.constant(0) },
);
const longString = fc.array(unit, { maxLength: 300 }).map((cs) => String.fromCodePoint(...cs));
holds("T-STR-CAT on strings of up to 300 code points", longString, 20_000, catHolds);

{
  const utf8 = new TextDecoder("utf-8", { ignoreBOM: true });
  const alphabet = [0x00, 0x01, 0x41, 0x7f, 0x80, 0xc3, 0xff];
  const spans: Uint8Array[] = [new Uint8Array(0)];
  let layer: number[][] = [[]];
  for (let len = 1; len <= 6; len++) {
    layer = layer.flatMap((t) => alphabet.map((b) => [...t, b]));
    spans.push(...layer.map((t) => Uint8Array.from(t)));
  }
  for (let len = 60; len <= 70; len++) {
    spans.push(new Uint8Array(len).fill(0x61));
    for (let at = 0; at < len; at++) for (const b of [0x00, 0x80]) spans.push(new Uint8Array(len).fill(0x61).fill(b, at, at + 1));
  }
  let n = 0;
  for (const span of spans) {
    for (const pad of [0, 3]) {
      const bytes = Uint8Array.from([...new Array(pad).fill(0x7a), ...span, 0x7a]);
      const got = asciiAt(bytes, pad, pad + span.length);
      const defined = span.length <= 64 && span.every((b) => b >= 0x01 && b <= 0x7f);
      if ((got !== undefined) !== defined) fail("T-ASCII: defined on the wrong spans", { span: hex(span), got });
      if (got !== undefined && got !== utf8.decode(span)) fail("T-ASCII: not the UTF-8 decode", { span: hex(span), got });
      n++;
    }
  }
  pass(`T-ASCII (exhaustive, ${n} spans: every span of up to 6 bytes over ${alphabet.length} bytes, and 60..70 bytes with one 00 or 80 anywhere, at two offsets)`);
}
