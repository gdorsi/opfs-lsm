/**
 * BU5 on the real function: a budget one byte larger never lowers a figure
 * of `hostBudget`. Before the budget was rounded down to a multiple of 128
 * bytes, flushRunBytes stepped up by one at some budgets, taking 10 bytes
 * from the merge share while the budget grew by 1, and maxSources fell
 * (budget.z3.py proves BU5 over every real budget).
 *
 * Scans every whole-byte budget from 8 to 70 MiB (about 8 s). Exits 1 if a
 * figure drops.
 *
 *   npx tsx formal/implicit/store/budget-monotone.ts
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
  console.error(`VIOLATION BU5: ${drops} figures drop at ${budgets} budgets from ${FROM} to ${TO} bytes when the budget grows by one byte`);
  process.exit(1);
}
console.log(`BU5 holds for every budget from ${FROM} to ${TO} bytes`);
