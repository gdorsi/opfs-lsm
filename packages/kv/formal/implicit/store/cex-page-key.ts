/**
 * PK1 counterexample (internal): run ids come from one counter per JS
 * context (`PageCache.nextRunId`, one id per SstReader, never reset). Past
 * 2^29 ids, `runId * 2^24 + page` passes 2^53 and rounds, so two blocks of
 * one run share a cache key, and the real PageCache hands block 1 the bytes
 * it loaded for block 0.
 *
 * Reaching it needs 2^29 readers opened in one tab or SharedWorker, one per
 * run file a load opens. No call sequence of the public API gets there in
 * practice. Exits 1 while the collision exists.
 *
 *   npx tsx formal/implicit/store/cex-page-key.ts
 */
import { Miss } from "../../../src/store/cursor.js";
import { ADMIT_MAIN, DEFAULT_CACHE_BYTES, pageKey, PageCache } from "../../../src/store/page-cache.js";

const run = 2 ** 29;
const cache = new PageCache(DEFAULT_CACHE_BYTES);
const block = (page: number) => async () => ({ value: `bytes of block ${page}`, bytes: 1 });
const first = cache.lookup(pageKey(run, 0), ADMIT_MAIN, block(0));
if (first instanceof Miss) await first.ready;
const second = cache.lookup(pageKey(run, 1), ADMIT_MAIN, block(1));
if (second instanceof Miss) {
  console.log("block 1 missed and loads its own bytes: no collision");
  process.exit(0);
}
console.error(`COUNTEREXAMPLE PK1: run id ${run}: pageKey(run, 0) = ${pageKey(run, 0)}, pageKey(run, 1) = ${pageKey(run, 1)}; a lookup of block 1 returns "${second}"`);
process.exit(1);
