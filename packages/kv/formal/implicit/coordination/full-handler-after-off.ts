/**
 * `onStorageFull`'s unsubscribe, and docs/reserve.md, "Answer": "Only the
 * holder answers". An answer calls no handler unsubscribed while an earlier
 * one ran, and a handle that closes mid-answer calls none of the rest, so the
 * next holder is the only one answering the offer it pulls.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/full-handler-after-off.ts
 * Exits 0 when a handler removed mid-answer is not called.
 *
 * Sequences, each on an origin too small for the reserve, so the first idle
 * pass offers (as tests/reserve.test.ts):
 * - one handle has two handlers. The first waits; while it waits the app
 *   unsubscribes the second, then lets the first finish;
 * - handle A has two handlers and handle B one. A's first waits; A closes,
 *   B takes the lock and answers the offer it pulls; then A's first
 *   finishes, and A, closed, calls its second.
 */
import { deleteWal } from "./support/env.js";
import { createLocalIngestClient, MeteredHost, MemoryFs, openHarnessDb } from "../../../src/testing.js";
import { BudgetFs } from "../../../tests/sim/byte-budget.js";

const MiB = 1024 * 1024;
const RESERVE = 4 * MiB;
const enc = new TextEncoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

type Db = Awaited<ReturnType<typeof openHarnessDb>>;
const quiet = [console.error, console.warn] as const;
console.error = () => undefined;
console.warn = () => undefined;

async function origin(name: string) {
  await deleteWal(name);
  const fs = new MemoryFs();
  const budget = new BudgetFs(fs, RESERVE / 2);
  const host = new MeteredHost(() => budget, { maxWalBytes: 1 << 30, reserveBytes: RESERVE, idleFlushMs: 20 });
  return () => openHarnessDb({ name, fs, ingest: createLocalIngestClient(host) });
}

function gated() {
  let ran = false;
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  return {
    handler: async () => {
      ran = true;
      await gate;
    },
    ran: () => ran,
    release,
  };
}

async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 300 && !cond(); i++) await sleep(10);
}

const openOne = await origin("cex-full-handler-after-off");
const db: Db = await openOne();
const first = gated();
db.onStorageFull(first.handler);
let secondCalls = 0;
let offReturned = false;
let calledAfterOff = false;
const offSecond = db.onStorageFull(async () => {
  secondCalls += 1;
  if (offReturned) calledAfterOff = true;
});
await db.put(enc.encode("k0"), enc.encode("v"));
await until(first.ran);
const firstRan = first.ran();
offSecond();
offReturned = true;
first.release();
await sleep(100);
await db.close();

const openTwo = await origin("cex-full-two-answer");
const a: Db = await openTwo();
const b: Db = await openTwo();
const aFirst = gated();
a.onStorageFull(aFirst.handler);
const answered: string[] = [];
a.onStorageFull(async () => void answered.push("A's second, after A closed"));
await sleep(50);
b.onStorageFull(async () => void answered.push("B"));
await a.put(enc.encode("k0"), enc.encode("v"));
await until(aFirst.ran);
const aRan = aFirst.ran();
await a.close();
await until(() => answered.includes("B"));
aFirst.release();
await sleep(100);
await b.close();
[console.error, console.warn] = quiet;

if (!firstRan || !aRan || !answered.includes("B")) {
  console.error(`setup failed: an offer did not reach the handlers (first ${firstRan}, A's first ${aRan}, answers [${answered.join(", ")}])`);
  process.exit(2);
}
const twoAnswered = answered.includes("A's second, after A closed");
if (calledAfterOff || twoAnswered) {
  if (calledAfterOff) {
    console.error("COUNTEREXAMPLE a handler ran after its unsubscribe returned:");
    console.error("  const off = db.onStorageFull(h2), while the first handler of the offer waits: off(), then the first handler resolves");
    console.error(`  h2 was then called ${secondCalls} time for that offer`);
  }
  if (twoAnswered) {
    console.error("COUNTEREXAMPLE two handles answered one offer:");
    console.error(`  A (two handlers) closed while its first handler waited; then: ${answered.join(", ")}`);
  }
  process.exit(1);
}
console.log(`not called: the second handler ran ${secondCalls} times, none after its unsubscribe; answers [${answered.join(", ")}]`);
process.exit(0);
