/**
 * LV1: every level `replaceRuns` returns holds its runs in key order, so
 * `RunLevel`, which binary-searches them, finds every key. Its sort orders
 * runs by smallest key, which only a run with a key range has. No product
 * path writes a range-less run into a level (a flush with no entry publishes
 * no run, and the merge session ends a run only after an entry), and the
 * manifest decoder refuses one, so no level that reaches the sort holds one.
 *
 * Checks that the decoder refuses a range-less L1 run, then installs a
 * compaction output in L1 beside a ranged run and reads a key of each.
 * Exits 1 if either fails.
 *
 *   npx tsx formal/implicit/store/replace-runs-order.ts
 */
import { compareBytes } from "../../../src/bytes.js";
import { CorruptDatabaseError } from "../../../src/errors.js";
import { decodeGeneration, encodeGeneration, type RunMeta } from "../../../src/store/generation.js";
import { replaceRuns } from "../../../src/store/levels.js";
import { NO_MARKS } from "../../../src/store/marks.js";
import { untilHit } from "../../../src/store/cursor.js";
import { PageCache } from "../../../src/store/page-cache.js";
import { RunLevel } from "../../../src/store/read.js";
import { asGeneration, asSeq } from "../../../src/seq.js";
import { readerOfBytes } from "../../../tests/runs.js";
import { encodeSstRef } from "../../../tests/oracle/sst-ref.js";

const run = (path: string, range?: [number, number]): RunMeta => ({
  path,
  level: 1,
  bytes: 1,
  ...(range ? { range: { smallest: Uint8Array.of(range[0]), largest: Uint8Array.of(range[1]) } } : {}),
  index: new Uint8Array(0),
  refs: new Uint8Array(0),
  marksThrough: asSeq(1),
});

let refused = false;
try {
  decodeGeneration(encodeGeneration({ generation: asGeneration(1), through: asSeq(1), marks: NO_MARKS, runs: [run("l1/c.sst", [5, 6]), run("l1/empty.sst")] }));
} catch (err) {
  if (!(err instanceof CorruptDatabaseError)) throw err;
  refused = true;
}
if (!refused) {
  console.error("VIOLATION LV1: the manifest decoder accepts an L1 run with no key range, which the level sort cannot place");
  process.exit(1);
}

const out = replaceRuns([run("l1/c.sst", [5, 6])], [], [run("l1/new.sst", [1, 2])]);
const sorted = out.every((r, i) => i === 0 || compareBytes(out[i - 1]!.range!.largest, r.range!.smallest) < 0);
const cache = new PageCache();
const level = new RunLevel(
  out.map((r) => readerOfBytes(encodeSstRef([r.range!.smallest, r.range!.largest].map((key) => ({ kind: "put" as const, key, value: key, seq: asSeq(1) }))), cache)),
);
const hits = await Promise.all([1, 5].map((k) => untilHit(() => level.get(Uint8Array.of(k)))));
console.log(`L1 after the install: ${out.map((r) => `${r.path}[${r.range!.smallest[0]}..${r.range!.largest[0]}]`).join(", ")}`);
if (!sorted || hits.some((hit) => !hit)) {
  console.error("VIOLATION LV1: replaceRuns leaves L1 out of key order, or the level's get misses a key it holds");
  process.exit(1);
}
console.log("LV1 holds: the decoder refuses a range-less L1 run, and replaceRuns keeps L1 in key order");
