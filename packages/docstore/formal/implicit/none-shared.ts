/**
 * IMP-NONE: `NONE` (src/derive.ts) is one mutable array that `indexEntries`
 * returns for every document missing a field, and that planRows and
 * `transact` use for every absent row. Nothing may write to it: one push
 * would give every later document without the field that entry. Its type is
 * `Entry[]`, so the compiler does not stop a push.
 *
 * Freezes it, so a write throws in these strict-mode modules, then runs
 * model-sequences.ts at length 2 (every pair of its 21 commands) and
 * model-random.ts (RUNS histories, seed SEED) on the same module instance.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/none-shared.ts [RUNS] [SEED]
 */
import { NONE } from "../../src/derive.js";

const RUNS = process.argv[2] ?? "300";
const SEED = process.argv[3] ?? "20261129";
Object.freeze(NONE);

process.argv.splice(2, Infinity, "2");
await import("./model-sequences.js");
process.argv.splice(2, Infinity, RUNS, SEED);
await import("./model-random.js");
if (NONE.length !== 0 || !Object.isFrozen(NONE)) {
  console.error("VIOLATION NONE changed");
  process.exit(1);
}
console.log(`IMP-NONE HOLDS: NONE frozen through every command pair and ${RUNS} random histories, seed ${SEED}`);
