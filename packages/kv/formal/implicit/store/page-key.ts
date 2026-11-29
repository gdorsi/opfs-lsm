/**
 * PK1 differential: the real `pageKey` and `metaKey` are the formula
 * page-key.z3.py proves exact below 2^29 run ids: for 200k random
 * (runId, page) pairs under the bound plus the edges, the double equals the
 * BigInt runId * 2^24 + page, and the meta slot is page 2^24 - 1.
 *
 *   npx tsx formal/implicit/store/page-key.ts
 */
import { metaKey, pageKey } from "../../../src/store/page-cache.js";

let state = 20261129;
const rand = (n: number) => {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) % n;
};
const cases: [number, number][] = [
  [0, 0],
  [0, 2 ** 24 - 1],
  [2 ** 29 - 1, 2 ** 24 - 1],
  [2 ** 29 - 1, 0],
  [1, 0],
];
for (let i = 0; i < 200_000; i++) cases.push([rand(2 ** 29), rand(2 ** 24)]);
for (const [run, page] of cases) {
  const want = BigInt(run) * 2n ** 24n + BigInt(page);
  if (BigInt(pageKey(run, page)) !== want) {
    console.error(`VIOLATION PK1: pageKey(${run}, ${page}) = ${pageKey(run, page)}, want ${want}`);
    process.exit(1);
  }
  if (metaKey(run) !== pageKey(run, 2 ** 24 - 1)) {
    console.error(`VIOLATION PK1: metaKey(${run}) is not slot 2^24 - 1`);
    process.exit(1);
  }
}
console.log(`page-key: PK1 holds on ${cases.length} pairs below 2^29 run ids`);
