import { ON_HEAP_BYTES, pooledCopier } from "./bytes.js";
import type { KeyBounds } from "./db.js";
import { throwCorrupt } from "./errors.js";

export type TupleValue = null | boolean | number | string;

/** `KeyBounds` with an upper bound, as `tupleBounds` returns. */
export type TupleBounds = Required<KeyBounds>;

const TAG_NULL = 0x01;
const TAG_FALSE = 0x02;
const TAG_TRUE = 0x03;
const TAG_NUMBER = 0x04;
const TAG_STRING = 0x05;
const utf8 = /* @__PURE__ */ new TextEncoder();
// `ignoreBOM` keeps a leading U+FEFF, which is part of the string. `fatal` rejects bytes no string encodes to.
const fromUtf8 = /* @__PURE__ */ new TextDecoder("utf-8", { ignoreBOM: true, fatal: true });
const f64Buf = /* @__PURE__ */ new Uint8Array(8);
const f64 = /* @__PURE__ */ new DataView(f64Buf.buffer);

// One buffer for every key under construction. A key is built synchronously
// from the first write to `take`, so nothing else can interleave.
let buf = /* @__PURE__ */ new Uint8Array(256);
let len = 0;

function flipF64(mask: number): void {
  f64.setUint32(0, f64.getUint32(0) ^ (mask | 0x80000000));
  f64.setUint32(4, f64.getUint32(4) ^ mask);
}

function room(n: number): void {
  if (len + n <= buf.length) return;
  const next = new Uint8Array(Math.max(buf.length * 2, len + n));
  next.set(buf.subarray(0, len));
  buf = next;
}

function write(bytes: Uint8Array): void {
  room(bytes.length);
  buf.set(bytes, len);
  len += bytes.length;
}

/** Past this many UTF-16 units TextEncoder beats the loop in `writeAscii`. */
const ASCII_LOOP_MAX = 64;

/**
 * Copies a short string of ASCII only, nearly every string, unit by unit with
 * each NUL as 00 FF. That beats the call into TextEncoder and needs no
 * well-formedness check, since ASCII holds no surrogate. Any other string
 * writes nothing and returns false.
 */
function writeAscii(s: string): boolean {
  const n = s.length;
  if (n > ASCII_LOOP_MAX) return false;
  room(n * 2);
  const out = buf;
  let w = len;
  for (let i = 0; i < n; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0x80) return false;
    out[w++] = c;
    if (c === 0) out[w++] = 0xff;
  }
  len = w;
  return true;
}

/** Encodes straight into `buf` (a UTF-16 unit is at most 3 UTF-8 bytes), then makes room for the escapes, which are rare. */
function writeEscaped(s: string): void {
  if (writeAscii(s)) return;
  if (!s.isWellFormed()) throw new RangeError("lone surrogate");
  room(s.length * 3);
  const start = len;
  len += utf8.encodeInto(s, buf.subarray(len)).written;
  let zeros = 0;
  for (let i = start; i < len; i++) if (buf[i] === 0) zeros++;
  if (zeros === 0) return;
  room(zeros);
  let w = len + zeros;
  for (let r = len - 1; r >= start; r--) {
    const b = buf[r]!;
    if (b === 0) buf[--w] = 0xff;
    buf[--w] = b;
  }
  len += zeros;
}

function writeValue(v: TupleValue): void {
  room(9);
  if (v === null) buf[len++] = TAG_NULL;
  else if (typeof v === "boolean") buf[len++] = v ? TAG_TRUE : TAG_FALSE;
  else if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new RangeError("non-finite number");
    buf[len++] = TAG_NUMBER;
    f64.setFloat64(0, v || 0);
    flipF64(f64.getInt32(0) >> 31);
    buf.set(f64Buf, len);
    len += 8;
  } else if (typeof v === "string") {
    buf[len++] = TAG_STRING;
    writeEscaped(v);
    room(1);
    buf[len++] = 0x00;
  } else {
    throw new TypeError("invalid tuple value");
  }
}

const copyLong = /* @__PURE__ */ pooledCopier();

/** A key of up to `ON_HEAP_BYTES` sits on the JS heap. A longer one comes from a pool. */
function take(): Uint8Array {
  return len > ON_HEAP_BYTES ? copyLong(buf.subarray(0, len)) : buf.slice(0, len);
}

/**
 * `prefix ++ enc(v1) ++ .. ++ enc(vn) ++ tail`. Throws a TypeError for a value
 * of another type, and a RangeError for a lone surrogate, a number that is not
 * finite, or a `tail` that starts with FF. A key of 65 bytes to 1 KiB is a
 * view of a buffer shared with other keys: read it through `byteOffset` and
 * `byteLength`, and `slice()` it before you post or transfer it.
 */
export function encodeTuple(values: readonly TupleValue[], prefix?: Uint8Array, tail?: Uint8Array): Uint8Array {
  if (tail !== undefined && tail[0] === 0xff) throw new RangeError("tail starts with 0xFF");
  len = 0;
  if (prefix) write(prefix);
  for (const v of values) writeValue(v);
  if (tail) write(tail);
  return take();
}

/** Every key whose field after `prefix` is a string that starts with `s`. */
export function stringPrefixBounds(prefix: Uint8Array, s: string): TupleBounds {
  len = 0;
  write(prefix);
  room(1);
  buf[len++] = TAG_STRING;
  writeEscaped(s);
  return tupleBounds(take());
}

/**
 * Every key that continues `prefix` where a field ends: `prefix` itself, a
 * longer tuple, or a tail of raw UTF-8. After a complete field the next byte is
 * a tag (01..05), a UTF-8 byte or nothing, never FF, so `prefix ++ FF` is
 * above all of them. `prefixBound` also takes the strings that continue
 * `prefix` with U+0000, which encode as 00 FF.
 */
export function tupleBounds(prefix: Uint8Array): TupleBounds {
  const endExclusive = new Uint8Array(prefix.length + 1);
  endExclusive.set(prefix);
  endExclusive[prefix.length] = 0xff;
  return { start: prefix, endExclusive };
}

function throwBadTuple(at: number): never {
  throwCorrupt(`bad tuple at ${at}`);
}

function fieldEnd(key: Uint8Array, at: number): number {
  switch (key[at]) {
    case TAG_NULL:
    case TAG_FALSE:
    case TAG_TRUE:
      return at + 1;
    case TAG_NUMBER:
      if (at + 9 <= key.length) return at + 9;
      break;
    case TAG_STRING:
      for (let i = at + 1; i < key.length; i++) {
        if (key[i] !== 0x00) continue;
        if (key[i + 1] !== 0xff) return i + 1;
        i++;
      }
      break;
  }
  throwBadTuple(at);
}

/** Where `count` fields from `from` end. It finds where each field ends and does not check what the field holds. */
export function skipTuple(key: Uint8Array, count: number, from = 0): number {
  let at = from;
  for (let i = 0; i < count; i++) at = fieldEnd(key, at);
  return at;
}

/**
 * `bytes[from, to)` as a string when it is at most `ASCII_LOOP_MAX` bytes of
 * ASCII with no U+0000, else undefined, for the caller's TextDecoder. On an
 * id or an indexed word, a TextDecoder call costs several times this loop.
 */
export function asciiAt(bytes: Uint8Array, from: number, to: number): string | undefined {
  if (to - from > ASCII_LOOP_MAX) return undefined;
  let s = "";
  let i = from;
  for (; i + 4 <= to; i += 4) {
    const a = bytes[i]!;
    const b = bytes[i + 1]!;
    const c = bytes[i + 2]!;
    const d = bytes[i + 3]!;
    if ((a | b | c | d) > 0x7f || !(a && b && c && d)) return undefined;
    s += String.fromCharCode(a, b, c, d);
  }
  for (; i < to; i++) {
    const c = bytes[i]!;
    if (c > 0x7f || c === 0) return undefined;
    s += String.fromCharCode(c);
  }
  return s;
}

function valueAt(key: Uint8Array, at: number, end: number): TupleValue {
  const tag = key[at]!;
  if (tag <= TAG_TRUE) return tag === TAG_NULL ? null : tag === TAG_TRUE;
  if (tag === TAG_NUMBER) {
    f64Buf.set(key.subarray(at + 1, at + 9));
    flipF64(~f64.getInt32(0) >> 31);
    const v = f64.getFloat64(0);
    // `encodeTuple` writes neither a number that is not finite nor -0.
    return Number.isFinite(v) && !Object.is(v, -0) ? v : throwBadTuple(at);
  }
  const ascii = asciiAt(key, at + 1, end - 1);
  if (ascii !== undefined) return ascii;
  let body = key.subarray(at + 1, end - 1);
  if (body.includes(0)) {
    const out = new Uint8Array(body.length);
    let n = 0;
    for (let i = 0; i < body.length; i++) {
      out[n++] = body[i]!;
      if (body[i] === 0) i++;
    }
    body = out.subarray(0, n);
  }
  try {
    return fromUtf8.decode(body);
  } catch {
    throwBadTuple(at);
  }
}

/**
 * Decodes `count` fields starting at byte `from`, or every field up to the
 * end of `key` when `count` is not given, and pushes them onto `values`.
 * `end` is where the last field stops, so a tail is `key.subarray(end)`. A
 * tail can start with any byte but FF, a tag included, so a key with a tail
 * needs its `count`. Throws `CorruptDatabaseError` for bytes `encodeTuple`
 * does not write, and for a key that ends before `count` fields.
 */
export function decodeTuple(key: Uint8Array, count?: number, from = 0, values: TupleValue[] = []): { values: TupleValue[]; end: number } {
  const stop = count === undefined ? Infinity : values.length + count;
  let at = from;
  while (values.length < stop && at < key.length) {
    const end = fieldEnd(key, at);
    values.push(valueAt(key, at, end));
    at = end;
  }
  if (stop < Infinity && values.length < stop) throwBadTuple(at);
  return { values, end: at };
}
