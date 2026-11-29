/**
 * EN6. The engine's CRC-32 (slicing-by-8, four lanes, crc32Combine) must be
 * the bytewise CRC-32 of src/store/crc32.ts: the reader checks every run
 * index the engine wrote with it, and a merge checks a run read in pieces
 * with crc32Combine. z3 proves the algorithm (en6-crc.py) given the tables;
 * this checks the engine's own tables and code:
 *
 * - exhaustive: the 12 x 256 table entries the engine fills, read out of its
 *   memory, are s^(8(k+1))(i) for slicing table k and s^512(b << 8k) for
 *   lane table 8 + k;
 * - exhaustive: crcUpdate from a random register equals the bytewise CRC
 *   for every length 0..1100 at every start offset 0..7 (every shape of the
 *   lane, 8-byte and byte loops), on two random fills;
 * - property: 2 000 random three-way splits of buffers up to 5 000 bytes
 *   give the register of the whole;
 * - crc32Combine(crc A, crc B, |B|) equals crc32(A ++ B) for every |B| in
 *   0..4096 (exhaustive), 300 random |B| up to 1 MiB, and 2 000 random
 *   lengths up to 2^32 - 1 against s^(8n) by 32 x 32 GF(2) matrix powers.
 * Seed 0xc3c.
 *
 *   npx tsx formal/implicit/engine/en6-crc.ts
 */
import { crc32 } from "../../../src/store/crc32.js";
import { engineHarness, fail, proveWithZ3 } from "./harness.ts";

proveWithZ3("en6-crc.py");

const h = await engineHarness();
const POLY = 0xedb88320;
const step = (c: number) => (c & 1 ? (POLY ^ (c >>> 1)) >>> 0 : c >>> 1);
const steps = (c: number, n: number) => {
  for (let k = 0; k < n; k++) c = step(c);
  return c;
};
/** The register after `data`, from register `r`, by src/store/crc32.ts. */
const bytewise = (r: number, data: Uint8Array) => ~crc32(data, ~r >>> 0) >>> 0;

let seed = 0xc3c;
const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
const fill = (n: number) => Uint8Array.from({ length: n }, () => rand() & 0xff);

const SIZE = 1 << 21;
const base = h.input_ptr(SIZE) >>> 0;
const put = (data: Uint8Array, at = 0) => new Uint8Array(h.memory.buffer).set(data, base + at);
const update = (r: number, at: number, n: number) => h.h_crc_update(r, base + at, n) >>> 0;

update(0, 0, 0);
const tables = new Uint32Array(h.memory.buffer, h.h_tables() >>> 0, 12 * 256).slice();
for (let k = 0; k < 8; k++) {
  for (let i = 0; i < 256; i++) if (tables[k * 256 + i] !== steps(i, 8 * (k + 1))) fail("en6 slicing table entry", { k, i, got: tables[k * 256 + i], want: steps(i, 8 * (k + 1)) });
}
for (let k = 0; k < 4; k++) {
  for (let b = 0; b < 256; b++) {
    const want = steps((b << (8 * k)) >>> 0, 512);
    if (tables[(8 + k) * 256 + b] !== want) fail("en6 lane table entry", { table: 8 + k, b, got: tables[(8 + k) * 256 + b], want });
  }
}

let lengths = 0;
for (let round = 0; round < 2; round++) {
  const data = fill(1100 + 8);
  put(data);
  for (let off = 0; off < 8; off++) {
    for (let n = 0; n <= 1100; n++) {
      const r = rand();
      const got = update(r, off, n);
      const want = bytewise(r, data.subarray(off, off + n));
      if (got !== want) fail("en6 crcUpdate differs from the bytewise CRC", { n, off, r, got, want });
      lengths++;
    }
  }
}

for (let i = 0; i < 2000; i++) {
  const n = rand() % 5001;
  const data = fill(n);
  put(data);
  const a = rand() % (n + 1);
  const b = a + (rand() % (n - a + 1));
  const r = rand();
  const pieces = update(update(update(r, 0, a), a, b - a), b, n - b);
  if (pieces !== update(r, 0, n)) fail("en6 a register read in pieces differs from the whole", { n, a, b });
}

/** s^(8n) as a 32 x 32 GF(2) matrix power: column j is the image of bit j. */
type Matrix = Uint32Array;
const apply = (m: Matrix, v: number) => {
  let out = 0;
  for (let j = 0; j < 32; j++) if ((v >>> j) & 1) out ^= m[j]!;
  return out >>> 0;
};
const compose = (a: Matrix, b: Matrix): Matrix => Uint32Array.from(b, (col) => apply(a, col));
const byteStep = Uint32Array.from({ length: 32 }, (_, j) => steps((1 << j) >>> 0, 8));
const power = (n: number): Matrix => {
  let result: Matrix = Uint32Array.from({ length: 32 }, (_, j) => (1 << j) >>> 0);
  let sq: Matrix = byteStep;
  for (let e = n; e > 0; e = Math.floor(e / 2)) {
    if (e % 2) result = compose(sq, result);
    sq = compose(sq, sq);
  }
  return result;
};

let combined = 0;
const checkCombine = (a: Uint8Array, b: Uint8Array) => {
  const got = h.h_crc_combine(crc32(a), crc32(b), b.length) >>> 0;
  const ab = new Uint8Array(a.length + b.length);
  ab.set(a);
  ab.set(b, a.length);
  if (got !== crc32(ab)) fail("en6 crc32Combine differs from the CRC of the concatenation", { a: a.length, b: b.length, got, want: crc32(ab) });
  combined++;
};
for (let n = 0; n <= 4096; n++) checkCombine(fill(rand() % 65), fill(n));
for (let i = 0; i < 300; i++) checkCombine(fill(rand() % 65), fill(rand() % (1 << 20)));
for (let i = 0; i < 2000; i++) {
  const n = i < 32 ? 2 ** i - 1 + (i & 1) : rand();
  const ca = rand();
  const cb = rand();
  const got = h.h_crc_combine(ca, cb, n) >>> 0;
  const want = (apply(power(n), ca) ^ cb) >>> 0;
  if (got !== want) fail("en6 crc32Combine differs from s^(8n)(crc A) ^ crc B", { n, ca, cb, got, want });
  combined++;
}
console.log(`en6 ok: 3072 table entries, ${lengths} lengths x offsets, 2000 split reads and ${combined} combines agree with the bytewise CRC (seed 0xc3c)`);
