/**
 * BU5 counterexample: a budget one byte larger lowers maxSources (and
 * l0StopRuns), or chunkBytes (and tailBytes). flushRunBytes steps up by one
 * at these budgets, which takes 10 bytes from the merge share while the
 * budget grew by 1, so the share drops past a multiple of what a source
 * needs. tests/budget.test.ts "never lowers a figure when the budget grows"
 * samples whole MiB only. Found by budget.z3.py and an integer scan.
 *
 * Reached through `openDb({ compactionMemoryBytes })`: the host derives its
 * budget from the smallest value any tab passed. Exits 1 while the drop
 * exists.
 *
 *   npx tsx formal/implicit/store/cex-budget-monotone.ts
 */
import { hostBudget, type HostBudget } from "../../../src/host/budget.js";

const pairs: [number, number][] = [
  [8497060, 8497061],
  [25346596, 25346597],
  [32433535, 32433536],
];
let broken = 0;
for (const [small, large] of pairs) {
  const a = hostBudget(small);
  const b = hostBudget(large);
  for (const key of Object.keys(a) as (keyof HostBudget)[]) {
    if (b[key] < a[key]) {
      broken++;
      console.log(`budget ${small} -> ${large}: ${key} ${a[key]} -> ${b[key]}`);
    }
  }
}
if (broken > 0) {
  console.error(`COUNTEREXAMPLE BU5: ${broken} figures drop when the budget grows by one byte`);
  process.exit(1);
}
console.log("BU5 holds at the recorded pairs");
