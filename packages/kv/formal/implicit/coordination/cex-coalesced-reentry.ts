/**
 * Counterexample (internal) to "One `pass` at a time" (src/turns.ts,
 * `coalesced`): a pass that calls its own runner before its first await
 * finds `running` still unset, since the assignment waits for the async
 * function to reach that await, and starts a second pass alongside itself.
 * No pass in the package calls its runner synchronously today.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/cex-coalesced-reentry.ts
 * Exits 1 while the bug exists.
 */
import { coalesced } from "../../../src/turns.js";

let inFlight = 0;
let most = 0;
let first = true;
const run = coalesced(async () => {
  inFlight++;
  most = Math.max(most, inFlight);
  if (first) {
    first = false;
    void run();
  }
  await new Promise((r) => setImmediate(r));
  inFlight--;
});
await run();
await new Promise((r) => setTimeout(r, 10));
if (most > 1) {
  console.error(`COUNTEREXAMPLE OnePass: ${most} passes in flight at once after a pass called its runner before its first await`);
  process.exit(1);
}
console.log("one pass at a time");
