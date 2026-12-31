/**
 * LV4 counterexample (internal): `planCompaction(meta, maxSources)` promises
 * a step of at most `maxSources` sources, and an L0 step takes
 * `l0.slice(-(maxSources - BASE_LEVEL))`. At maxSources 4 that is
 * `slice(-0)`, every L0 run, so the step reads all of L0 instead of none.
 *
 * `hostBudget` never gives fewer than 18 sources (budget.z3.py, BU1), so no
 * public call reaches it; the planner states the precondition.
 * Exits 1 while the plan passes maxSources.
 *
 *   npx tsx formal/implicit/store/cex-plan-one-source.ts
 */
import type { RunMeta } from "../../../src/store/generation.js";
import { planCompaction } from "../../../src/store/levels.js";
import { NO_MARKS } from "../../../src/store/marks.js";
import { asSeq } from "../../../src/seq.js";

const l0 = (i: number): RunMeta => ({
  path: `l0/${i}.sst`,
  level: 0,
  bytes: 1,
  range: { smallest: Uint8Array.of(i), largest: Uint8Array.of(i) },
  index: new Uint8Array(0),
  refs: new Uint8Array(0),
  marksThrough: asSeq(i),
});
const runs = [5, 4, 3, 2, 1].map(l0);
const plan = planCompaction({ runs, marks: NO_MARKS }, 4);
const sources = plan?.kind === "merge" ? plan.sources.length : 0;
console.log(`maxSources 4, ${runs.length} L0 runs: the plan reads ${sources} sources`);
if (sources > 4) {
  console.error(`COUNTEREXAMPLE LV4: planCompaction with maxSources 4 plans ${sources} sources`);
  process.exit(1);
}
