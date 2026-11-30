/**
 * A2. The key codec is a prefix code on segments: `decodeKey(encodeKey(k))`
 * is `k`, and `encodeKey(p)` is a byte prefix of `encodeKey(k)` exactly when
 * `p` is a segment prefix of `k`. `loadRange(p)` and `removeRange(p)` read
 * the byte range `prefixBound(encodeKey(p))`, so they reach exactly the keys
 * under `p`: a document id that is a string prefix of another never reaches
 * the other's chunks.
 *
 * index.test.ts samples 5,000 random keys. This enumerates every key of 0 to
 * 3 segments over 12 segments chosen at the frame's edges (empty, NUL bytes,
 * one segment the string prefix of another, a 255 and a 256 byte segment
 * whose length takes the high byte, astral and 2-byte characters): 1,885
 * keys and every one of their 3.5 million (prefix, key) pairs. Then it stores
 * every key of up to 2 segments in a real kv and checks `loadRange` for each
 * of them as a prefix, and `removeRange` for a sample.
 */
import "fake-indexeddb/auto";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { kvStorage } from "../../src/index.ts";
import { decodeKey, encodeKey } from "../../src/key.ts";

const SEGMENTS = ["", "a", "b", "ab", "ba", "\u0000", "a\u0000", "\u0000a", "é", "\u{1F600}", "x".repeat(255), "x".repeat(256)];

function keysUpTo(n: number): string[][] {
  let level: string[][] = [[]];
  const out: string[][] = [[]];
  for (let i = 0; i < n; i++) {
    level = level.flatMap((k) => SEGMENTS.map((s) => [...k, s]));
    out.push(...level);
  }
  return out;
}

const startsWith = (k: readonly string[], p: readonly string[]) => p.length <= k.length && p.every((s, i) => k[i] === s);
function bytesStartWith(k: Uint8Array, p: Uint8Array): boolean {
  if (p.length > k.length) return false;
  for (let i = 0; i < p.length; i++) if (k[i] !== p[i]) return false;
  return true;
}
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((s, i) => s === b[i]);

function fail(message: string): never {
  console.error(`A2 violated: ${message}`);
  process.exit(1);
}

const keys = keysUpTo(3);
const encoded = keys.map(encodeKey);
keys.forEach((k, i) => {
  if (!same(decodeKey(encoded[i]!), k)) fail(`decodeKey(encodeKey(${JSON.stringify(k)})) differs`);
});
let pairs = 0;
for (let i = 0; i < keys.length; i++) {
  for (let j = 0; j < keys.length; j++) {
    pairs++;
    if (bytesStartWith(encoded[i]!, encoded[j]!) !== startsWith(keys[i]!, keys[j]!)) {
      fail(`bytes say ${JSON.stringify(keys[j])} ${startsWith(keys[i]!, keys[j]!) ? "is not" : "is"} a prefix of ${JSON.stringify(keys[i])}`);
    }
  }
}

const db = await openHarnessDb({ name: `implicitamcodec${process.pid}`, forceMemory: true, maxWalBytes: 1 << 30 });
const storage = kvStorage(db);
const stored = keysUpTo(2).filter((k) => k.length > 0);
for (const [i, k] of stored.entries()) await storage.save(k, Uint8Array.of(i & 0xff, i >> 8));
const id = (k: readonly string[]) => JSON.stringify(k);
for (const p of keysUpTo(2)) {
  const got = (await storage.loadRange(p)).map((c) => id(c.key)).sort();
  const want = stored.filter((k) => startsWith(k, p)).map(id).sort();
  if (JSON.stringify(got) !== JSON.stringify(want)) fail(`loadRange(${id(p)}) read ${got.length} keys, ${want.length} are under it`);
}
for (const p of [["a"], ["x".repeat(255)], ["\u0000"], ["ab", "a"]]) {
  await storage.removeRange(p);
  const left = (await storage.loadRange([])).map((c) => id(c.key));
  const wrong = stored.filter((k) => startsWith(k, p) === left.includes(id(k)));
  if (wrong.length > 0) fail(`removeRange(${id(p)}) left or removed the wrong keys: ${wrong.slice(0, 3).map(id).join(", ")}`);
  stored.splice(0, stored.length, ...stored.filter((k) => !startsWith(k, p)));
}
await storage.close?.();
console.log(`A2: VERIFIED over ${keys.length} keys of up to 3 segments (${pairs} prefix pairs) and ${keysUpTo(2).length} loadRange prefixes on kv`);
