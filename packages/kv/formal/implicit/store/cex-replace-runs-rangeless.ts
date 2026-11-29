/**
 * LV1 counterexample (internal): `replaceRuns` sorts each level with a
 * comparator that calls any run with no key range equal to every other run.
 * That is not an order, so with one range-less run in a level the sort can
 * leave ranged runs out of key order, and `RunLevel`, which drops range-less
 * runs and binary-searches the rest, then misses keys. Here a compaction
 * output lands in L1 beside a range-less L1 run, and `get` of a key the
 * level holds returns nothing.
 *
 * No product path writes a range-less run into a level: a flush with no
 * entry publishes no run, and the merge session ends a run only after an
 * entry (it returns DONE with an empty writer). A manifest on disk may still
 * name one: the manifest decoder accepts a run with no range. Exits 1 while
 * the sort can misorder.
 *
 *   npx tsx formal/implicit/store/cex-replace-runs-rangeless.ts
 */
import { compareBytes } from "../../../src/bytes.js";
import type { RunMeta } from "../../../src/store/generation.js";
import { replaceRuns } from "../../../src/store/levels.js";
import { untilHit } from "../../../src/store/cursor.js";
import { PageCache } from "../../../src/store/page-cache.js";
import { RunLevel } from "../../../src/store/read.js";
import { asSeq } from "../../../src/seq.js";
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

const runs = [run("l1/c.sst", [5, 6]), run("l1/empty.sst")];
const out = replaceRuns(runs, [], [run("l1/new.sst", [1, 2])]);
const ranged = out.filter((r) => r.range);
const sorted = ranged.every((r, i) => i === 0 || compareBytes(ranged[i - 1]!.range!.largest, r.range!.smallest) < 0);
console.log(`L1 after the install: ${out.map((r) => `${r.path}${r.range ? `[${r.range.smallest[0]}..${r.range.largest[0]}]` : "(no range)"}`).join(", ")}`);
// The level as a tab reads it, its runs in manifest order, each holding the two keys of its range.
const cache = new PageCache();
const level = new RunLevel(
  out.map((r) => readerOfBytes(encodeSstRef(r.range ? [r.range.smallest, r.range.largest].map((key) => ({ kind: "put" as const, key, value: key, seq: asSeq(1) })) : []), cache)),
);
const hit = await untilHit(() => level.get(Uint8Array.of(1)));
console.log(`get of key 1, which l1/new.sst holds: ${hit ? "found" : "not found"}`);
if (!sorted) {
  console.error("COUNTEREXAMPLE LV1: replaceRuns leaves L1's ranged runs out of key order beside a range-less run, and the level's get misses");
  process.exit(1);
}
console.log("replaceRuns kept the ranged runs in key order");
