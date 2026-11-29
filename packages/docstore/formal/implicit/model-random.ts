/**
 * IMP-MAINT, wider and random: the checks of model-sequences.ts over three
 * ids, nine values per field, Unicode words, schema upgrades to any subset of
 * the indexes (none included, which makes writes blind) with puts from the
 * older handle while the new one backfills, and histories of up to 30 commands.
 * Evidence, not proof.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/model-random.ts [RUNS] [SEED]
 */
import fc from "fast-check";
import { IDS, cmd } from "./lib/random.js";
import { ALL } from "./lib/schema.js";
import { Violation, World } from "./lib/world.js";

const RUNS = Number(process.argv[2] ?? 200);
const SEED = Number(process.argv[3] ?? 20261129);
const t0 = performance.now();
let states = 0;
await fc.assert(
  fc.asyncProperty(fc.array(cmd, { maxLength: 30, size: "max" }), async (cmds) => {
    const w = new World(ALL);
    const done: string[] = [];
    try {
      await w.open();
      for (const c of cmds) {
        done.push(c.label);
        await w.run(c);
        await w.check(IDS);
        states++;
      }
    } catch (err) {
      throw new Error(`${err instanceof Violation ? err.message : String(err)}\n  history: ${done.join(" ; ")}`);
    } finally {
      await w.close().catch(() => undefined);
    }
  }),
  { numRuns: RUNS, seed: SEED, includeErrorInReport: true },
).catch((err: unknown) => {
  console.error(String(err));
  process.exit(1);
});
console.log(`IMP-MAINT HOLDS (random): ${RUNS} histories, seed ${SEED}, ${states} checked states, ${((performance.now() - t0) / 1000).toFixed(1)} s`);
