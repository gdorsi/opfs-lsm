/**
 * BU5 counterexample: a budget one byte larger lowers maxSources (and
 * l0StopRuns), or chunkBytes (and tailBytes). flushRunBytes steps up by one
 * at these budgets, which takes 10 bytes from the merge share while the
 * budget grew by 1, so the share drops past a multiple of what a source
 * needs. tests/budget.test.ts "never lowers a figure when the budget grows"
 * samples whole MiB only. Found by budget.z3.py and an integer scan.
 *
 * Scans every whole-byte budget from 8 to 70 MiB (about 8 s), so it lists
 * the bug fixed only once no figure drops anywhere in that range.
 *
 * Reached through `openDb({ compactionMemoryBytes })`: the host derives its
 * budget from the smallest value any tab passed. Exits 1 while the drop
 * exists.
 *
 *   npx tsx formal/implicit/store/cex-budget-monotone.ts
 */
import { hostBudget, type HostBudget } from "../../../src/host/budget.js";

const MiB = 1024 * 1024;
const FROM = 8 * MiB;
const TO = 70 * MiB;

let prev = hostBudget(FROM);
const keys = Object.keys(prev) as (keyof HostBudget)[];
let drops = 0;
let budgets = 0;
for (let bytes = FROM + 1; bytes <= TO; bytes++) {
  const next = hostBudget(bytes);
  let dropped = false;
  for (const key of keys) {
    if (next[key] < prev[key]) {
      drops++;
      dropped = true;
      if (drops <= 5) console.log(`budget ${bytes - 1} -> ${bytes}: ${key} ${prev[key]} -> ${next[key]}`);
    }
  }
  if (dropped) budgets++;
  prev = next;
}
if (drops > 0) {
  console.error(`COUNTEREXAMPLE BU5: ${drops} figures drop at ${budgets} budgets from ${FROM} to ${TO} bytes when the budget grows by one byte`);
  process.exit(1);
}
console.log(`BU5 holds for every budget from ${FROM} to ${TO} bytes`);
