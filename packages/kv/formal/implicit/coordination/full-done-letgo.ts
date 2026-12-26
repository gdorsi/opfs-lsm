/**
 * docs/reserve.md, "Answer": a handle that started an answer posts
 * `full-done` once its handlers settle, also when a handler unsubscribes
 * itself (the usual "once" pattern) and so lets go of the full lock
 * mid-answer. Were it silent, with no other holder to pull the offer, the
 * host would stay `offered` and never write the reserve again.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/full-done-letgo.ts
 * Exits 0 when a holder that let go of the lock mid-answer still answers.
 *
 * Sequence, for each handler: an origin too small for the reserve, so the
 * first idle pass offers (as tests/reserve.test.ts, "writes the reserve once
 * a handler frees space outside kv"). The handler frees space outside kv.
 * The control handler stays subscribed; the other calls its own unsubscribe
 * first. Then the test waits for the reserve file, with further flushes.
 */
import { deleteWal } from "./support/env.js";
import type { Db } from "../../../src/index.js";
import { RESERVE_PATH } from "../../../src/host/reserve.js";
import { createLocalIngestClient, MeteredHost, ingest, MemoryFs, openHarnessDb } from "../../../src/testing.js";
import { BudgetFs } from "../../../tests/sim/byte-budget.js";

const MiB = 1024 * 1024;
const BUDGET = 12 * MiB;
const RESERVE = 4 * MiB;
const enc = new TextEncoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Outcome = { readonly calls: number; readonly reserve: number };

async function run(name: string, once: boolean): Promise<Outcome> {
  await deleteWal(name);
  const fs = new MemoryFs();
  const budget = new BudgetFs(fs, RESERVE / 2);
  const host = new MeteredHost(() => budget, { maxWalBytes: 1 << 30, reserveBytes: RESERVE, idleFlushMs: 20 });
  const db: Db = await openHarnessDb({ name, fs, ingest: createLocalIngestClient(host) });
  let calls = 0;
  const off = db.onStorageFull(async () => {
    calls += 1;
    if (once) off();
    budget.limit = BUDGET;
  });
  await db.put(enc.encode("k0"), enc.encode("v"));
  for (let i = 0; i < 300 && budget.sizeOf(RESERVE_PATH) !== RESERVE; i++) {
    await sleep(10);
    if (calls > 0 && i % 50 === 49) {
      await db.put(enc.encode(`k${i}`), enc.encode("v"));
      await ingest(db).catch(() => undefined);
    }
  }
  const out = { calls, reserve: budget.sizeOf(RESERVE_PATH) };
  await db.close();
  return out;
}

const quiet = [console.error, console.warn] as const;
console.error = () => undefined;
console.warn = () => undefined;
const control = await run("cex-full-done-control", false);
const letgo = await run("cex-full-done-letgo", true);
[console.error, console.warn] = quiet;

if (control.calls !== 1 || control.reserve !== RESERVE) {
  console.error(`setup failed: the subscribed handler ran ${control.calls} times and the reserve holds ${control.reserve} bytes`);
  process.exit(2);
}
if (letgo.calls === 1 && letgo.reserve === 0) {
  console.error("COUNTEREXAMPLE reserve never written again: a handler that unsubscribes itself (`const off = db.onStorageFull(async () => { off(); ... })`)");
  console.error(`  ran ${letgo.calls} time and freed space; the reserve holds ${letgo.reserve} of ${RESERVE} bytes after 3 s and 6 more flushes`);
  console.error(`  the same handler, still subscribed, gets the reserve back (${control.reserve} bytes): its handle posts full-done, this one does not`);
  process.exit(1);
}
console.log(`answered: the once handler ran ${letgo.calls} time and the reserve holds ${letgo.reserve} bytes`);
process.exit(0);
