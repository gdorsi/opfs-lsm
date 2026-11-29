/**
 * Whole tuples through the real codec, exhaustive over a stated domain:
 * every tuple of up to `FORMATS_TUPLE_LEN` (default 3) values from `VALUES`,
 * which holds each kind, the number boundaries and the strings where the
 * escape, a tag byte or a code point length class sits.
 *
 * T-TUP-ORDER   bytes order exactly as tuples order (kind, then number, then
 *               code points; a proper prefix first), and equal bytes are
 *               equal tuples (-0 is 0)
 * T-TUP-TAIL    with tails (raw bytes that do not start with FF) on tuples
 *               of one length: the tuple decides, then the tail bytes
 * T-TUP-INV     decodeTuple(key, count, prefix) gives the values (-0 as 0),
 *               `end` where the tail starts, and skipTuple the same end
 * T-TUP-BOUNDS  tupleBounds(enc(p)) holds exactly the tuples that extend p,
 *               and every key that extends p with a tail
 * T-TUP-SPB     stringPrefixBounds(raw, s) holds exactly the keys whose next
 *               field is a string that starts with s, whatever follows
 * T-TUP-CANON   every byte string of up to 5 bytes over tag, escape and UTF-8
 *               boundary bytes either fails with CorruptDatabaseError or
 *               decodes to values whose encoding is that byte string: decode
 *               takes only what encode writes (numbers: T-NUM-CANON)
 *
 * Orders are checked by sorting every key and comparing neighbours with the
 * reference order: two total orders that agree on neighbours of a sorted
 * list agree on every pair.
 *
 *   npx tsx formal/implicit/formats/tuple-compose.ts
 */
import { compareBytes } from "../../../src/bytes.js";
import { CorruptDatabaseError } from "../../../src/errors.js";
import { decodeTuple, encodeTuple, skipTuple, stringPrefixBounds, tupleBounds, type TupleBounds, type TupleValue } from "../../../src/tuple.js";
import { fail, hex, pass, sign } from "./lib.ts";

const MAX_LEN = Number(process.env.FORMATS_TUPLE_LEN ?? 3);

const VALUES: TupleValue[] = [
  null, false, true,
  -Number.MAX_VALUE, -1, -Number.MIN_VALUE, 0, Number.MIN_VALUE, 1, 2 ** 53, Number.MAX_VALUE,
  "", "\0", "\0\0", "\x01", "\x05", "a", "a\0", "a\0b", "ab", "\x7f", "\x80", "￿", "\u{1f600}", "\u{10ffff}",
];
const TAILS: (Uint8Array | undefined)[] = [undefined, [0x00], [0x01], [0x05], [0x61, 0x62], [0xc3, 0xa9], [0xfe], [0x00, 0xff]].map((t) =>
  t ? Uint8Array.from(t) : undefined,
);
const RAW = Uint8Array.of(0x64, 0x00);

const rank = (v: TupleValue): number => (v === null ? 0 : v === false ? 1 : v === true ? 2 : typeof v === "number" ? 3 : 4);

function compareValue(a: TupleValue, b: TupleValue): number {
  const r = rank(a) - rank(b);
  if (r !== 0) return sign(r);
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "string" && typeof b === "string") {
    const x = Array.from(a, (c) => c.codePointAt(0)!);
    const y = Array.from(b, (c) => c.codePointAt(0)!);
    for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return sign(x[i]! - y[i]!);
    return sign(x.length - y.length);
  }
  return 0;
}

function compareTuple(a: readonly TupleValue[], b: readonly TupleValue[]): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    const d = compareValue(a[i]!, b[i]!);
    if (d !== 0) return d;
  }
  return sign(a.length - b.length);
}

const extendsTuple = (q: readonly TupleValue[], p: readonly TupleValue[]): boolean =>
  q.length >= p.length && p.every((v, i) => compareValue(v, q[i]!) === 0);

function tuplesUpTo(n: number, values: readonly TupleValue[]): TupleValue[][] {
  const out: TupleValue[][] = [[]];
  let layer: TupleValue[][] = [[]];
  for (let len = 1; len <= n; len++) {
    layer = layer.flatMap((t) => values.map((v) => [...t, v]));
    out.push(...layer);
  }
  return out;
}

type Keyed = { values: TupleValue[]; tail?: Uint8Array | undefined; key: Uint8Array };

/** Sort by bytes, then check that `ref` agrees with every neighbour. */
function sortedAgree(what: string, keys: Keyed[], ref: (a: Keyed, b: Keyed) => number): Keyed[] {
  const sorted = [...keys].sort((a, b) => compareBytes(a.key, b.key));
  for (let i = 1; i < sorted.length; i++) {
    const a = sorted[i - 1]!;
    const b = sorted[i]!;
    const bytes = sign(compareBytes(a.key, b.key));
    const want = ref(a, b);
    if (bytes !== want) fail(`${what}: byte order ${bytes}, tuple order ${want}`, { a: a.values, aTail: a.tail, b: b.values, bTail: b.tail, aKey: hex(a.key), bKey: hex(b.key) });
  }
  return sorted;
}

const all = tuplesUpTo(MAX_LEN, [...VALUES, -0]);
const keyed = all.map((values) => ({ values, key: encodeTuple(values) }));
sortedAgree("T-TUP-ORDER", keyed, (a, b) => compareTuple(a.values, b.values));
pass(`T-TUP-ORDER (exhaustive, ${keyed.length} tuples of up to ${MAX_LEN} of ${VALUES.length + 1} values, -0 included)`);

let tailed = 0;
for (let len = 0; len <= MAX_LEN; len++) {
  const keys = all
    .filter((t) => t.length === len)
    .flatMap((values) => TAILS.map((tail) => ({ values, tail, key: encodeTuple(values, undefined, tail) })));
  sortedAgree(`T-TUP-TAIL (length ${len})`, keys, (a, b) => compareTuple(a.values, b.values) || sign(compareBytes(a.tail ?? new Uint8Array(0), b.tail ?? new Uint8Array(0))));
  tailed += keys.length;
}
pass(`T-TUP-TAIL (exhaustive, ${tailed} keys: every tuple above with each of ${TAILS.length} tails, per tuple length)`);

let decoded = 0;
for (const values of all) {
  const want = JSON.stringify(values.map((v) => (v === 0 ? 0 : v)));
  for (const raw of [undefined, RAW]) {
    for (const tail of TAILS) {
      const key = encodeTuple(values, raw, tail);
      const from = raw?.length ?? 0;
      const out = decodeTuple(key, values.length, from);
      const end = key.length - (tail?.length ?? 0);
      if (JSON.stringify(out.values) !== want || out.end !== end || skipTuple(key, values.length, from) !== end) {
        fail("T-TUP-INV", { values, raw, tail, key: hex(key), out });
      }
      if (!tail && JSON.stringify(decodeTuple(key, undefined, from).values) !== want) fail("T-TUP-INV without count", { values, raw });
      decoded++;
    }
  }
}
pass(`T-TUP-INV (exhaustive, ${decoded} keys: with and without a raw prefix, each tail)`);

const within = (key: Uint8Array, b: TupleBounds): boolean => compareBytes(key, b.start) >= 0 && compareBytes(key, b.endExclusive) < 0;

const plain = tuplesUpTo(MAX_LEN, VALUES);
const sorted = plain.map((values) => ({ values, key: encodeTuple(values, RAW) })).sort((a, b) => compareBytes(a.key, b.key));
const lowerBound = (bound: Uint8Array): number => {
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (compareBytes(sorted[mid]!.key, bound) < 0) lo = mid + 1;
    else hi = mid;
  }
  return lo;
};
const prefixes = tuplesUpTo(MAX_LEN - 1, VALUES);
for (const p of prefixes) {
  const bounds = tupleBounds(encodeTuple(p, RAW));
  const lo = lowerBound(bounds.start);
  const hi = lowerBound(bounds.endExclusive);
  let extenders = 0;
  for (let len = 0; len <= MAX_LEN - p.length; len++) extenders += VALUES.length ** len;
  if (hi - lo !== extenders) fail("T-TUP-BOUNDS: the bounds hold another count of keys than extend the prefix", { p, held: hi - lo, extenders });
  for (let i = lo; i < hi; i++) if (!extendsTuple(sorted[i]!.values, p)) fail("T-TUP-BOUNDS: holds a key that does not extend the prefix", { p, q: sorted[i]!.values });
  for (const v of [undefined, ...VALUES]) {
    for (const tail of TAILS) {
      const q = v === undefined ? p : [...p, v];
      if (!within(encodeTuple(q, RAW, tail), bounds)) fail("T-TUP-BOUNDS: misses a key that extends the prefix with a tail", { p, q, tail });
    }
  }
}
pass(`T-TUP-BOUNDS (exhaustive, ${prefixes.length} prefixes against ${sorted.length} tuples, and every one-value extension with each tail)`);

const ALPHABET = ["\0", "\x01", "a", "b", "\x7f", "\xe9", "￿", "\u{1f600}"];
const strings = tuplesUpTo(3, ALPHABET).map((t) => t.join(""));
const shortStrings = tuplesUpTo(2, ALPHABET).map((t) => t.join(""));
const others: TupleValue[] = [null, false, true, -1, 0, 1];
let spb = 0;
for (const s of shortStrings) {
  const bounds = stringPrefixBounds(RAW, s);
  for (const t of strings) {
    for (const rest of [[], [null], ["\0"], [Number.MAX_VALUE, "z"]] as TupleValue[][]) {
      for (const tail of [undefined, Uint8Array.of(0x00), Uint8Array.of(0x61)]) {
        const holds = within(encodeTuple([t, ...rest], RAW, tail), bounds);
        if (holds !== t.startsWith(s)) fail("T-TUP-SPB", { s, t, rest, tail, holds });
        spb++;
      }
    }
  }
  for (const v of others) if (within(encodeTuple([v, "a"], RAW), bounds)) fail("T-TUP-SPB holds another kind", { s, v });
}
pass(`T-TUP-SPB (exhaustive, ${spb} keys: ${shortStrings.length} prefixes against ${strings.length} strings with 4 rests and 3 tails)`);

{
  const alphabet = [0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x61, 0x7f, 0x80, 0xa9, 0xc3, 0xed, 0xff];
  let layer: number[][] = [[]];
  let n = 0;
  let accepted = 0;
  for (let len = 0; len <= 5; len++) {
    if (len > 0) layer = layer.flatMap((t) => alphabet.map((b) => [...t, b]));
    for (const t of layer) {
      const key = Uint8Array.from(t);
      let values: TupleValue[];
      try {
        values = decodeTuple(key).values;
      } catch (err) {
        if (!(err instanceof CorruptDatabaseError)) fail("T-TUP-CANON: a refusal that is not CorruptDatabaseError", { key: hex(key), err: String(err) });
        n++;
        continue;
      }
      if (hex(encodeTuple(values)) !== hex(key)) fail("T-TUP-CANON: decode takes bytes encode does not write", { key: hex(key), values });
      accepted++;
      n++;
    }
  }
  pass(`T-TUP-CANON (exhaustive, ${n} byte strings of up to 5 bytes over ${alphabet.length} bytes, ${accepted} of them keys)`);
}
