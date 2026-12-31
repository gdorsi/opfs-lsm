/**
 * EN2. Every length the engine writes into a block or an index goes through
 * writeVarint, and the TypeScript reader decodes it (RecordWalker,
 * decodeIndex), as does the engine's own BlockWalk. z3 proves the round
 * trip for every u32 (en2-varint.py) on a model of the four functions; this
 * pins the model to the code:
 *
 * - the engine's writeVarint emits the model's bytes and its BlockWalk.varint
 *   decodes them, for every v < 2^17, every 2^k - 1, 2^k, 2^k + 1, and
 *   100k random u32 (seed 0x7a1);
 * - src/store/sst.ts decodeIndex reads each of them as a block length;
 * - src/store/sst.ts RecordWalker reads each v <= 2^22 as a key length,
 *   through its fast paths and `len`.
 *
 *   npx tsx formal/implicit/engine/en2-varint.ts
 */
import { crc32 } from "../../../src/store/crc32.js";
import { blockBytes, decodeIndex, RecordWalker } from "../../../src/store/sst.js";
import { engineHarness, fail, proveWithZ3 } from "./harness.ts";

proveWithZ3("en2-varint.py");

const h = await engineHarness();
const out = h.h_new_bytes();

function model(v: number): number[] {
  const bytes: number[] = [];
  while (v >= 0x80) {
    bytes.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  bytes.push(v);
  return bytes;
}

const values = new Set<number>();
for (let v = 0; v < 1 << 17; v++) values.add(v);
for (let k = 0; k <= 32; k++) for (const d of [-1, 0, 1]) values.add(Math.min(2 ** 32 - 1, Math.max(0, 2 ** k + d)));
let seed = 0x7a1;
const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
for (let i = 0; i < 100_000; i++) values.add(rand());

const BIG = (1 << 22) + 64;
const block = new Uint8Array(BIG);
const view = new DataView(block.buffer);
let walked = 0;

for (const v of values) {
  h.h_bytes_clear(out);
  h.h_write_varint(out, v);
  const at = h.h_bytes_ptr(out) >>> 0;
  const len = h.h_bytes_len(out) >>> 0;
  const got = [...new Uint8Array(h.memory.buffer, at, len)];
  const want = model(v);
  if (got.join() !== want.join()) fail("en2 writeVarint bytes differ from the model", { v, got, want });
  const back = h.h_varint(at, 0, len);
  if (back !== BigInt(v) || h.h_varint_at() >>> 0 !== len) fail("en2 BlockWalk.varint does not read back writeVarint", { v, back, at: h.h_varint_at() });

  // An index of one block whose separator is empty and whose length and count of puts are v.
  const body = Uint8Array.of(1, 0, 0, 0, 0, ...got, ...got);
  const index = new Uint8Array(body.length + 4);
  index.set(body);
  new DataView(index.buffer).setUint32(body.length, crc32(body), true);
  const decoded = decodeIndex(index, v);
  if (decoded.blockStart[1] !== v) fail("en2 decodeIndex reads another block length", { v, got: decoded.blockStart[1] });
  if (decoded.puts[0] !== v) fail("en2 decodeIndex reads another count of puts", { v, got: decoded.puts[0] });

  if (v <= 1 << 22) {
    // u32 count 1 | varint prefix 0 | del record: tag, seq, varint key length v, v key bytes.
    view.setUint32(0, 1, true);
    block[4] = 0;
    block[5] = 2;
    block.set(got, 14);
    const w = new RecordWalker(blockBytes(block, view, 0, 14 + got.length + v));
    w.next();
    if (w.keyLen !== v || w.keyAt !== 14 + got.length) fail("en2 RecordWalker reads another key length", { v, keyLen: w.keyLen, keyAt: w.keyAt });
    walked++;
  }
}
console.log(`en2 ok: ${values.size} values round-trip through writeVarint, BlockWalk.varint and decodeIndex; ${walked} through RecordWalker`);
