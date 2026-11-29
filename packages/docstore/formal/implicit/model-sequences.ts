/**
 * IMP-MAINT: after any sequence of puts, modify, modifyMany, deletes, clear,
 * close/reopen, ingest and schema upgrades, kv holds exactly the catalog, one
 * row per document (its JSON) and, in each index the catalog does not mark
 * failed, exactly the entries the documents derive, values included: no
 * orphan, no missing entry, no stale value. Every read of every index agrees,
 * the change feed rebuilds the documents, and `before` gives each document's
 * entries in the state before its change.
 *
 * Exhaustive: every sequence of LENGTH commands (default 3) over the 21 of
 * lib/commands.ts, ids x and y, two values per field, checked after every
 * command. Every shorter sequence is a prefix of one of them.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/model-sequences.ts [LENGTH]
 */
import { ALPHABET } from "./lib/commands.js";
import { ALL } from "./lib/schema.js";
import { Violation, World, type Labeled } from "./lib/world.js";

const LENGTH = Number(process.argv[2] ?? 3);
const n = ALPHABET.length;
const total = n ** LENGTH;
const t0 = performance.now();
let steps = 0;

for (let s = 0; s < total; s++) {
  const w = new World(ALL);
  const done: string[] = [];
  try {
    await w.open();
    await w.check(["x", "y"]);
    for (let i = 0, rest = s; i < LENGTH; i++, rest = Math.floor(rest / n)) {
      const cmd: Labeled = ALPHABET[rest % n]!(w);
      done.push(cmd.label);
      await w.run(cmd);
      await w.check(["x", "y"]);
      steps++;
    }
  } catch (err) {
    console.error(`VIOLATION after ${done.join(" ; ")}`);
    console.error(err instanceof Violation ? err.message : err);
    process.exit(1);
  } finally {
    await w.close().catch(() => undefined);
  }
}
console.log(`IMP-MAINT VERIFIED: ${total} sequences of ${LENGTH} over ${n} commands, ${steps} checked states, ${((performance.now() - t0) / 1000).toFixed(1)} s`);
