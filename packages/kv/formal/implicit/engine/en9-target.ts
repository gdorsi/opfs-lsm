/**
 * EN9. engine/index.ts merge_open converts `target_bytes`, an f64, with
 * `<usize>targetBytes` and relies on the conversion saturating (abi.md:
 * "implementations saturate it to their address size", so JS can pass
 * Number.MAX_SAFE_INTEGER for one output run). A trapping conversion would
 * turn any f64 outside 0..2^32 - 1 into a RuntimeError. This opens a merge
 * of five 18-byte entries on the shipped engine for every class of f64 and
 * counts the output runs: a run ends at the first entry whose running size
 * reaches the saturated target, so the count shows the value the engine
 * took. Exhaustive over the conversion's classes: NaN, -Infinity, negative,
 * -0, fractions, 0..2^32 - 1, 2^32 and past it, 2^53 - 1, Infinity.
 *
 *   npx tsx formal/implicit/engine/en9-target.ts
 */
import { encodeRunIn, openMergeIn } from "../../../src/store/engine.js";
import { asSeq } from "../../../src/seq.js";
import { stopOf } from "../../../tests/oracle/stops.js";
import { fail, shipped } from "./harness.ts";

const engine = shipped();
const entries = [..."abcde"].map((c, i) => ({ kind: "put" as const, key: new TextEncoder().encode(c), value: new Uint8Array(0), seq: asSeq(i + 1) }));
const ENTRY = 13 + 1 + 4;
const run = encodeRunIn(engine, entries);

const saturate = (t: number) => (Number.isNaN(t) || t <= 0 ? 0 : t >= 2 ** 32 - 1 ? 2 ** 32 - 1 : Math.trunc(t));
const runsFor = (target: number) => {
  let k = 1;
  while (k * ENTRY < target && k < entries.length) k++;
  return Math.ceil(entries.length / k);
};

const CLASSES = [NaN, -Infinity, -1e300, -1, -0.5, -0, 0, 0.5, 1, 17.9, 18, 18.5, 36, 54, 89.99, 90, 91, 2 ** 31, 2 ** 32 - 1.5, 2 ** 32 - 1, 2 ** 32, 2 ** 32 + 5, Number.MAX_SAFE_INTEGER, 1e300, Infinity];
for (const target of CLASSES) {
  let runs = 0;
  try {
    const core = openMergeIn(engine, { sources: [[{ size: run.end.bytes, index: run.end.index }]], dropTombstones: false, marks: [], targetBytes: target, chunkBytes: 1 << 16, tailBytes: 1 << 16, yieldBytes: 1 << 30 });
    for (;;) {
      const stop = stopOf(core.pump());
      if (stop.kind === "need") for (const d of stop.demands) core.feed(d.source, run.body.subarray(d.offset, d.offset + d.length));
      if (stop.kind === "run-end") runs++;
      if (stop.kind === "done") break;
    }
    core.close();
  } catch (error) {
    fail(`en9 merge_open with target_bytes ${target} threw: ${(error as Error).message}`);
  }
  const want = runsFor(saturate(target));
  if (runs !== want) fail("en9 the engine took another target than the saturated one", { target, runs, want, saturated: saturate(target) });
}
console.log(`en9 ok: ${CLASSES.length} f64 classes of target_bytes convert by saturation, none traps`);
