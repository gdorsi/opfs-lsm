/**
 * EN5. No false negative between the engine's Bloom filter and the reader's
 * probe. z3 proves the probe arithmetic (en5-bloom.py); this runs the code:
 *
 * - the engine's keyHash equals src/store/bloom.ts bloomHash for every key
 *   of length 0..2 (65 793 keys) and 50k random keys of length 0..64;
 * - for 20k random hashes and edge hashes (0, 1, 2^31, 2^32 - 1), a filter
 *   the engine's appendBloom builds from that one hash has exactly the bits
 *   bloomMightContain probes: it answers true, and false once any one set
 *   bit is cleared; for filter sizes of 1, 7, 100 and 5 000 keys;
 * - runs the shipped encoder writes with 0..300 keys and 5 000 keys (every
 *   branch of the bit count): the filter is the bytes between the data and
 *   the footer, its length is the formula's, its hash count is 7, and
 *   bloomMightContain holds for every key.
 *
 *   npx tsx formal/implicit/engine/en5-bloom.ts
 */
import { encodeRunIn } from "../../../src/store/engine.js";
import { bloomHash, bloomMightContain } from "../../../src/store/bloom.js";
import { readFooter } from "../../../src/store/sst.js";
import { asSeq } from "../../../src/seq.js";
import { engineHarness, fail, proveWithZ3, shipped } from "./harness.ts";

proveWithZ3("en5-bloom.py");

const h = await engineHarness();
let seed = 0xb100;
const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);

const scratch = h.input_ptr(64);
let hashed = 0;
const checkHash = (key: Uint8Array) => {
  new Uint8Array(h.memory.buffer).set(key, scratch);
  const got = h.h_key_hash(scratch, key.length) >>> 0;
  if (got !== bloomHash(key)) fail("en5 keyHash differs from bloomHash", { key, got, want: bloomHash(key) });
  hashed++;
};
checkHash(new Uint8Array(0));
for (let a = 0; a < 256; a++) {
  checkHash(Uint8Array.of(a));
  for (let b = 0; b < 256; b++) checkHash(Uint8Array.of(a, b));
}
for (let i = 0; i < 50_000; i++) checkHash(Uint8Array.from({ length: rand() % 65 }, () => rand() & 0xff));

const out = h.h_new_bytes();
const hashes = h.h_new_bytes();
const bloomLen = (keys: number) => (Math.max(Math.max(keys, 1) * 10, 64) + 7) >> 3;
let probed = 0;
for (const keys of [1, 7, 100, 5000]) {
  const len = bloomLen(keys);
  const one = [0, 1, 2 ** 31, 2 ** 32 - 1, ...Array.from({ length: 5000 }, rand)];
  for (const hash of one) {
    h.h_bytes_clear(out);
    h.h_bytes_clear(hashes);
    // One real hash, padded with copies of it so the filter is sized for `keys` keys.
    for (let k = 0; k < keys; k++) h.h_bytes_push_u32(hashes, hash);
    if (h.h_append_bloom(out, hashes) >>> 0 !== len) fail("en5 appendBloom returned another length", { keys });
    const bits = new Uint8Array(h.memory.buffer, h.h_bytes_ptr(out) >>> 0, len).slice();
    const filter = { bits, hashCount: 7 };
    if (!bloomMightContain(filter, hash)) fail("en5 a filter misses the hash it was built from", { keys, hash });
    for (let i = 0; i < bits.length * 8; i++) {
      if (!(bits[i >> 3]! & (1 << (i & 7)))) continue;
      bits[i >> 3]! ^= 1 << (i & 7);
      if (bloomMightContain(filter, hash)) fail("en5 the engine set a bit the reader never probes", { keys, hash, bit: i });
      bits[i >> 3]! ^= 1 << (i & 7);
    }
    probed++;
  }
}

const engine = shipped();
let runs = 0;
for (const n of [...Array.from({ length: 301 }, (_, i) => i), 5000]) {
  const keys = Array.from({ length: n }, (_, i) => new TextEncoder().encode(`k/${i}/${rand() % 1000}`));
  const unique = [...new Map(keys.map((k) => [Buffer.from(k).toString("hex"), k])).values()];
  const run = encodeRunIn(engine, unique.map((key, i) => ({ kind: i % 5 ? "put" : "del", key, value: Uint8Array.of(i & 0xff), seq: asSeq(i + 1) }) as const));
  const { dataLen, bloomHashCount } = readFooter(run.body, run.body.byteLength);
  const bits = run.body.subarray(dataLen, run.body.byteLength - 24);
  if (bits.length !== bloomLen(unique.length) || bloomHashCount !== 7) fail("en5 the run's filter has another size or hash count", { n: unique.length, len: bits.length, bloomHashCount });
  for (const key of unique) if (!bloomMightContain({ bits, hashCount: bloomHashCount }, bloomHash(key))) fail("en5 a run's filter misses one of its keys", { n, key });
  runs++;
}
console.log(`en5 ok: ${hashed} keys hash alike, ${probed} one-hash filters set exactly the probed bits, ${runs} runs hold every key (seed 0xb100)`);
