/**
 * EN3. The reader finds a key's block by the separators the engine wrote
 * into the run's index: the last block whose separator is <= the key. That
 * is only right when each separator sits above the previous block's last
 * key and at or below its own block's first key. z3 proves the formula
 * (en3-separators.py); this runs the shipped encoder (wasm/engine.wasm,
 * encode_sst) and the TypeScript reader (decodeIndex, SstReader):
 *
 * - exhaustive: every pair a < b of keys over the bytes {00, 01, ff} of
 *   length 0..3 (40 keys, 780 pairs), as a run of two blocks (values of
 *   20 000 bytes put each key in its own block): the separator of block 1
 *   is the shortest prefix of b above a;
 * - exhaustive: one run of all 40 keys, a block each, and every key of
 *   length 0..4 over the same bytes (121 keys) asked of SstReader.get;
 * - property: 300 runs of random key subsets with value sizes 0..12 000
 *   (seed 0x5e9), so blocks hold several keys and cut at random places:
 *   the block rule for every block, and a get of every probe key.
 *
 *   npx tsx formal/implicit/engine/en3-separators.ts
 */
import { compareBytes } from "../../../src/bytes.js";
import { bloomHash } from "../../../src/store/bloom.js";
import { untilHit } from "../../../src/store/cursor.js";
import { encodeRunIn } from "../../../src/store/engine.js";
import { DEFAULT_CACHE_BYTES, PageCache } from "../../../src/store/page-cache.js";
import { SstReader } from "../../../src/store/sst-reader.js";
import type { EncodedRun, SstEntry } from "../../../src/store/sst.js";
import { asSeq } from "../../../src/seq.js";
import { bytesFile } from "../../../tests/runs.js";
import { checkSeparators, fail, proveWithZ3, shipped } from "./harness.ts";

proveWithZ3("en3-separators.py");

const engine = shipped();
const ALPHABET = [0x00, 0x01, 0xff];
function keysUpTo(n: number): Uint8Array[] {
  const out: Uint8Array[] = [new Uint8Array(0)];
  let level: Uint8Array[] = [new Uint8Array(0)];
  for (let len = 1; len <= n; len++) {
    level = level.flatMap((k) => ALPHABET.map((b) => Uint8Array.of(...k, b)));
    out.push(...level);
  }
  return out.sort(compareBytes);
}
const KEYS = keysUpTo(3);
const PROBES = keysUpTo(4);
const hex = (k: Uint8Array) => Buffer.from(k).toString("hex");

const put = (key: Uint8Array, size: number, seq: number): SstEntry => ({ kind: "put", key, value: new Uint8Array(size).fill(seq & 0xff), seq: asSeq(seq) });

async function getsAgree(run: EncodedRun, held: Uint8Array[], what: unknown): Promise<void> {
  const reader = new SstReader(bytesFile(run.body), new PageCache(DEFAULT_CACHE_BYTES), { ...run.end, marksThrough: asSeq(Number.POSITIVE_INFINITY) });
  const set = new Set(held.map(hex));
  for (const k of PROBES) {
    const hit = await untilHit(() => reader.get(k, bloomHash(k)));
    const found = hit !== undefined;
    if (found !== set.has(hex(k))) fail(`en3 SstReader.get ${found ? "finds a key the run lacks" : "misses a key the run holds"}`, { what, key: k });
  }
}

let pairs = 0;
for (let i = 0; i < KEYS.length; i++) {
  for (let j = i + 1; j < KEYS.length; j++) {
    const run = encodeRunIn(engine, [put(KEYS[i]!, 20_000, 1), put(KEYS[j]!, 20_000, 2)]);
    if (checkSeparators(run, { a: KEYS[i], b: KEYS[j] }) !== 2) fail("en3 a 20 000-byte value did not end its block", { a: KEYS[i], b: KEYS[j] });
    pairs++;
  }
}

const all = encodeRunIn(engine, KEYS.map((k, i) => put(k, 20_000, i + 1)));
if (checkSeparators(all, "all 40 keys") !== KEYS.length) fail("en3 the run of all keys does not have a block per key");
await getsAgree(all, KEYS, "all 40 keys");

let seed = 0x5e9;
const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32;
let blocks = 0;
for (let r = 0; r < 300; r++) {
  const held = KEYS.filter(() => rand() < 0.6);
  if (!held.length) continue;
  const run = encodeRunIn(engine, held.map((k, i) => put(k, Math.floor(rand() * 12_000), i + 1)));
  blocks += checkSeparators(run, { run: r, held });
  await getsAgree(run, held, { run: r });
}
console.log(`en3 ok: ${pairs} key pairs, one run of every key, and 300 random runs (${blocks} blocks, seed 0x5e9): every separator is the shortest prefix above the block before, and every get lands`);
