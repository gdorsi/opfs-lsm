/**
 * EN4. A block with an offset table stays under 64 KiB, so its u16 offsets
 * do not wrap, and the table points where the reader's sampleAt looks.
 * z3 proves the formulas (en4-blocks.py). This runs the shipped encoder
 * (wasm/engine.wasm, encode_sst) and walks every block with the reader's
 * RecordWalker:
 *
 * - every block of two or more records is at most 32 KiB (BLOCK_TARGET);
 * - offset j of the table is where record 4 (j + 1) starts;
 * - the records end exactly where the table starts, and give back the
 *   entries that went in.
 *
 * Property test: 1500 runs, seed 0xb10c, of keys with long shared
 * prefixes and value sizes near 32 KiB, near the varint steps
 * (127/128, 16383/16384) and small, with tombstones.
 *
 *   npx tsx formal/implicit/engine/en4-blocks.ts
 */
import { compareBytes } from "../../../src/bytes.js";
import { encodeRunIn } from "../../../src/store/engine.js";
import { blockBytes, decodeIndex, RecordWalker, type SstEntry } from "../../../src/store/sst.js";
import { asSeq } from "../../../src/seq.js";
import { fail, proveWithZ3, shipped } from "./harness.ts";

proveWithZ3("en4-blocks.py");

const BLOCK_TARGET = 32 << 10;
const engine = shipped();
let seed = 0xb10c;
const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
const pick = <T>(xs: readonly T[]) => xs[Math.floor(rand() * xs.length)]!;
const bytes = (n: number) => Uint8Array.from({ length: n }, () => Math.floor(rand() * 256));
const cat = (a: Uint8Array, b: Uint8Array) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

const SIZES = [
  () => Math.floor(rand() * 12),
  () => pick([126, 127, 128, 129, 16382, 16383, 16384, 16385]),
  () => 100 + Math.floor(rand() * 400),
  () => 5000 + Math.floor(rand() * 11000),
  () => 30000 + Math.floor(rand() * 5000),
];

let blocks = 0;
let tabled = 0;
let longest = 0;
for (let r = 0; r < 1500; r++) {
  const prefix = bytes(pick([0, 3, 200, 3000, 20000]));
  const size = pick(SIZES);
  const count = 1 + Math.floor(rand() * pick([4, 40, 400]));
  const seen = new Map<string, SstEntry>();
  for (let i = 0; i < count; i++) {
    const key = cat(prefix, Uint8Array.from({ length: Math.floor(rand() * pick([3, 20, 300])) }, () => pick([0, 1, 2, 0xff])));
    const seq = asSeq(i + 1);
    seen.set(Buffer.from(key).toString("hex"), rand() < 0.15 ? { kind: "del", key, seq } : { kind: "put", key, value: bytes(size()), seq });
  }
  const entries = [...seen.values()].sort((a, b) => compareBytes(a.key, b.key));
  const run = encodeRunIn(engine, entries);
  const index = decodeIndex(run.end.index, run.end.bytes);
  const view = new DataView(run.body.buffer, run.body.byteOffset, run.body.byteLength);
  let e = 0;
  for (let b = 0; b < index.sepEnd.length; b++) {
    const start = index.blockStart[b]!;
    const len = index.blockStart[b + 1]! - start;
    const w = new RecordWalker(blockBytes(run.body, view, start, len));
    const what = { run: r, block: b, len, count: w.count };
    if (w.count >= 2 && len > BLOCK_TARGET) fail("en4 a block of several records passes BLOCK_TARGET", what);
    const starts: number[] = [];
    for (let i = 0; i < w.count; i++) {
      starts.push(w.o - start);
      w.next();
      const want = entries[e++];
      const key = cat(run.body.subarray(w.prefixAt, w.prefixAt + w.prefixLen), run.body.subarray(w.keyAt, w.keyAt + w.keyLen));
      if (!want || compareBytes(key, want.key) !== 0 || w.isPut() !== (want.kind === "put") || (want.kind === "put" && compareBytes(w.valueInPlace(), want.value) !== 0)) {
        fail("en4 a block gives back another entry than went in", { ...what, record: i });
      }
    }
    if (w.o !== w.end) fail("en4 the records do not end where the offset table starts", { ...what, o: w.o, end: w.end });
    for (let j = 0; 4 * (j + 1) < w.count; j++) {
      const at = view.getUint16(w.end + 2 * j, true);
      if (at !== starts[4 * (j + 1)]) fail("en4 an offset does not point at its record", { ...what, j, at, want: starts[4 * (j + 1)] });
    }
    if (w.end + 2 * Math.floor((w.count - 1) / 4) !== start + len && w.count > 0) fail("en4 the offset table does not end the block", what);
    blocks++;
    if (w.count > 4) tabled++;
    if (w.count >= 2) longest = Math.max(longest, len);
  }
  if (e !== entries.length) fail("en4 the blocks hold another number of entries", { run: r, got: e, want: entries.length });
}
console.log(`en4 ok: 1500 runs (seed 0xb10c), ${blocks} blocks, ${tabled} with an offset table; the longest block of several records is ${longest} bytes`);
