/**
 * SQ1 differential: the real `seqIn` is the formula seq-codec.z3.py proves
 * things about (the u64 little-endian value, rounded to the nearest double),
 * and the seq `encodeRunIn` writes into a record reads back as itself
 * through `seqIn`, for every seq a flush can write (a safe integer).
 *
 * 200k random 8-byte patterns plus the edges, and 200k random safe-integer
 * seqs plus the edges around 2^24, 2^32 and 2^53. Property evidence for the
 * TypeScript side; the unbounded statement is the z3 proof.
 *
 *   npx tsx formal/implicit/store/seq-codec.ts
 */
import { seqIn } from "../../../src/store/cursor.js";
import { encodeRunIn, type FlatEngine } from "../../../src/store/engine.js";
import { asSeq } from "../../../src/seq.js";

function fail(msg: string): never {
  console.error(`VIOLATION ${msg}`);
  process.exit(1);
}

let state = 20261129;
const rand32 = () => {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return state >>> 0;
};

const u64 = (b: Uint8Array) => b.reduce((v, x, i) => v + (BigInt(x) << BigInt(8 * i)), 0n);

const patterns: Uint8Array[] = [new Uint8Array(8), new Uint8Array(8).fill(0xff)];
for (let i = 0; i < 8; i++) {
  const one = new Uint8Array(8);
  one[i] = 0xff;
  patterns.push(one);
}
for (let i = 0; i < 200_000; i++) {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setUint32(0, rand32(), true);
  new DataView(b.buffer).setUint32(4, rand32() >>> (i % 3 === 0 ? 11 : 0), true);
  patterns.push(b);
}
for (const b of patterns) {
  const got = seqIn(b, 0);
  const want = Number(u64(b));
  if (got !== want) fail(`SQ1: seqIn([${[...b]}]) = ${got}, model ${want}`);
}

/** The bytes `encodeRunIn` hands the engine, caught before the engine runs. */
function encodedSeq(seq: number): Uint8Array {
  let input: Uint8Array | undefined;
  const mem = new WebAssembly.Memory({ initial: 1 });
  const ex = {
    memory: mem,
    input_ptr: () => 8,
    encode_sst: (p: number, len: number) => {
      input = new Uint8Array(mem.buffer, p, len).slice();
      throw new Error("captured");
    },
  };
  const engine = [ex, false] as unknown as FlatEngine;
  try {
    encodeRunIn(engine, [{ kind: "del", key: Uint8Array.of(1), seq: asSeq(seq) }]);
  } catch (err) {
    if (!(err instanceof Error) || err.message !== "captured") throw err;
  }
  return input!;
}

const seqs = [0, 1, 2 ** 24 - 1, 2 ** 24, 2 ** 31, 2 ** 32 - 1, 2 ** 32, 2 ** 32 + 1, 2 ** 52, 2 ** 53 - 2, Number.MAX_SAFE_INTEGER];
for (let i = 0; i < 200_000; i++) seqs.push((rand32() % 2 ** 21) * 2 ** 32 + rand32());
for (const seq of seqs) {
  const rec = encodedSeq(seq);
  const want = new Uint8Array(8);
  new DataView(want.buffer).setBigUint64(0, BigInt(seq), true);
  if (rec.subarray(1, 9).some((x, i) => x !== want[i])) fail(`SQ1: encodeRunIn writes seq ${seq} as [${[...rec.subarray(1, 9)]}], not its u64 little-endian bytes`);
  const back = seqIn(rec, 1);
  if (back !== seq) fail(`SQ1: seq ${seq} written by encodeRunIn reads back as ${back}`);
}
console.log(`seq-codec: SQ1 holds on ${patterns.length} byte patterns and ${seqs.length} written seqs`);
