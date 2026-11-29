/**
 * The real number field of `encodeTuple` / `decodeTuple` against the z3
 * model in tuple-number.z3.py: every vector the model wrote, then 20k
 * fast-check doubles against the same formula, and the order on the real
 * bytes directly.
 *
 *   npx tsx formal/implicit/formats/tuple-number.ts   (after python3 -I tuple-number.z3.py)
 */
import { readFileSync } from "node:fs";
import fc from "fast-check";
import { compareBytes } from "../../../src/bytes.js";
import { CorruptDatabaseError } from "../../../src/errors.js";
import { decodeTuple, encodeTuple } from "../../../src/tuple.js";
import { fail, hex, holds, pass, sign } from "./lib.ts";

type Vectors = {
  encode: { bits: string; enc: string }[];
  decode: { bytes: string; accepts: boolean; dec: string }[];
};

const vectors = JSON.parse(readFileSync(new URL("./vectors/tuple-number.json", import.meta.url), "utf8")) as Vectors;
const scratch = new DataView(new ArrayBuffer(8));

const floatOf = (bits: bigint): number => {
  scratch.setBigUint64(0, bits);
  return scratch.getFloat64(0);
};
const bitsOf = (x: number): bigint => {
  scratch.setFloat64(0, x);
  return scratch.getBigUint64(0);
};
const bytesOf = (u64: bigint): number[] => {
  scratch.setBigUint64(0, u64);
  return Array.from(new Uint8Array(scratch.buffer));
};

/** The z3 model's `enc`, as a u64. Checked against every vector before it judges the real code. */
function modelEnc(x: number): bigint {
  const n = x === 0 ? 0n : bitsOf(x);
  return n >> 63n ? ~n & 0xffffffffffffffffn : n ^ (1n << 63n);
}

for (const v of vectors.encode) {
  const x = floatOf(BigInt(`0x${v.bits}`));
  const want = [0x04, ...bytesOf(BigInt(`0x${v.enc}`))];
  const got = Array.from(encodeTuple([x]));
  if (hex(got) !== hex(want)) fail("encodeTuple differs from the z3 model", { bits: v.bits, x, got: hex(got), want: hex(want) });
  if (modelEnc(x) !== BigInt(`0x${v.enc}`)) fail("modelEnc differs from the z3 model", { bits: v.bits });
  const back = decodeTuple(Uint8Array.from(got)).values[0];
  if (!Object.is(back, x === 0 ? 0 : x)) fail("decodeTuple(encodeTuple(x)) is not x (-0 as 0)", { bits: v.bits, back });
}
pass(`real encodeTuple and decodeTuple match the z3 model on ${vectors.encode.length} encode vectors`);

for (const v of vectors.decode) {
  const key = Uint8Array.from([0x04, ...bytesOf(BigInt(`0x${v.bytes}`))]);
  let got: number | "refused";
  try {
    got = decodeTuple(key).values[0] as number;
  } catch (err) {
    if (!(err instanceof CorruptDatabaseError)) throw err;
    got = "refused";
  }
  if (!v.accepts) {
    if (got !== "refused") fail("decodeTuple takes bytes the z3 model refuses", { bytes: v.bytes, got });
  } else if (got === "refused" || bitsOf(got) !== BigInt(`0x${v.dec}`)) {
    fail("decodeTuple differs from the z3 model", { bytes: v.bytes, got, want: v.dec });
  }
}
pass(`real decodeTuple matches the z3 model on ${vectors.decode.length} decode vectors`);

const finite = fc.oneof(
  fc.double({ noNaN: true, noDefaultInfinity: true }),
  fc.bigInt({ min: 0n, max: (1n << 64n) - 1n }).map(floatOf).filter(Number.isFinite),
  fc.constantFrom(0, -0, Number.MIN_VALUE, -Number.MIN_VALUE, 2 ** 53, -(2 ** 53), Number.MAX_VALUE, -Number.MAX_VALUE),
);

holds("encodeTuple of a finite number is the z3 model's enc", finite, 20_000, (x) => {
  const got = hex(encodeTuple([x]));
  const want = hex([0x04, ...bytesOf(modelEnc(x))]);
  return got === want ? undefined : `x=${x}: ${got} != ${want}`;
});

holds("number keys compare as the numbers do (real bytes)", fc.tuple(finite, finite), 20_000, ([a, b]) => {
  const bytes = sign(compareBytes(encodeTuple([a]), encodeTuple([b])));
  const nums = a < b ? -1 : a > b ? 1 : 0;
  return bytes === nums ? undefined : `${a} vs ${b}: bytes say ${bytes}`;
});
