/**
 * LV1: every level `replaceRuns` returns holds its runs in key order, so
 * `RunLevel`, which binary-searches them, finds every key. Its sort orders
 * runs by smallest key, which only a run with a key range has. No product
 * path writes a range-less run into a level (a flush with no entry publishes
 * no run, and the merge session ends a run only after an entry), and the
 * manifest decoder reads the run list under its CRC, which only that
 * encoder writes, so no level that reaches the sort holds one.
 *
 * Installs a compaction output in L1 beside a ranged run and reads a key of
 * each. Exits 1 if the level is out of order or misses one.
 *
 *   npx tsx formal/implicit/store/replace-runs-order.ts
 */
import { compareBytes } from "../../../src/bytes.js";
import { bloomHash } from "../../../src/store/bloom.js";
import type { RunMeta } from "../../../src/store/generation.js";
import { replaceRuns } from "../../../src/store/levels.js";
import { untilHit } from "../../../src/store/cursor.js";
import { DEFAULT_CACHE_BYTES, PageCache } from "../../../src/store/page-cache.js";
import { RunLevel } from "../../../src/store/read.js";
import { asSeq } from "../../../src/seq.js";
import { readerOfBytes } from "../../../tests/runs.js";
import { encodeSstRef } from "../../../tests/oracle/sst-ref.js";

const run = (path: string, range: [number, number]): RunMeta => ({
  path,
  level: 1,
  bytes: 1,
  range: { smallest: Uint8Array.of(range[0]), largest: Uint8Array.of(range[1]) },
  index: new Uint8Array(0),
  refs: new Uint8Array(0),
  marksThrough: asSeq(1),
});

const out = replaceRuns([run("l1/c.sst", [5, 6])], [], [run("l1/new.sst", [1, 2])]);
const sorted = out.every((r, i) => i === 0 || compareBytes(out[i - 1]!.range!.largest, r.range!.smallest) < 0);
const cache = new PageCache(DEFAULT_CACHE_BYTES);
const level = new RunLevel(
  out.map((r) => readerOfBytes(encodeSstRef([r.range!.smallest, r.range!.largest].map((key) => ({ kind: "put" as const, key, value: key, seq: asSeq(1) }))), cache)),
);
const hits = await Promise.all([1, 5].map((k) => untilHit(() => level.get(Uint8Array.of(k), bloomHash(Uint8Array.of(k))))));
console.log(`L1 after the install: ${out.map((r) => `${r.path}[${r.range!.smallest[0]}..${r.range!.largest[0]}]`).join(", ")}`);
if (!sorted || hits.some((hit) => !hit)) {
  console.error("VIOLATION LV1: replaceRuns leaves L1 out of key order, or the level's get misses a key it holds");
  process.exit(1);
}
console.log("LV1 holds: replaceRuns keeps L1 in key order and the level finds a key of each run");
