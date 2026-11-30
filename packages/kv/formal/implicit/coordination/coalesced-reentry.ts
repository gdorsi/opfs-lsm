/**
 * "One `pass` at a time" (src/turns.ts, `coalesced`) also holds for a pass
 * that calls its own runner before its first await: `running` names the
 * pass before the pass starts, so the call queues behind it instead of
 * starting a second pass alongside.
 *
 * HOLDS. One run: the first pass calls its runner synchronously, and at most
 * one pass is in flight at any time.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/coalesced-reentry.ts
 */
import { coalesced } from "../../../src/turns.js";

let inFlight = 0;
let most = 0;
let passes = 0;
const run = coalesced(async () => {
  inFlight++;
  passes++;
  most = Math.max(most, inFlight);
  if (passes === 1) void run();
  await new Promise((r) => setImmediate(r));
  inFlight--;
  return "done";
});
await run();
await new Promise((r) => setTimeout(r, 10));
if (most > 1) {
  console.error(`OnePass violated: ${most} passes in flight at once after a pass called its runner before its first await`);
  process.exit(1);
}
if (passes !== 2) {
  console.error(`OnePass violated: the call made inside the first pass ran ${passes - 1} more passes, not 1`);
  process.exit(1);
}
console.log("one pass at a time, also when a pass calls its runner before its first await");
