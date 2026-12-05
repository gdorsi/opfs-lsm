/**
 * Sign-out across two tabs in real Chrome, while the other tab has a write in flight.
 *
 *   pnpm --filter @opfs-lsm/tanstack-query browser:signout
 *
 * Tab B writes 20 KB results in four loops. Tab A calls `clear()` once B's results are in the store. Nothing may be
 * stored when `clear()` returns, nor 400 ms later. In the second run B has no BroadcastChannel, so it keeps writing
 * with the epoch it read, and only the epoch check stops it. Each run uses a database of its own.
 */
import { setTimeout as sleep } from "node:timers/promises";
import { check, inBrowser, type Browser } from "./browser.ts";

const ROUNDS = 3;

async function round(browser: Browser, db: string, announced: boolean) {
  const label = `${announced ? "announced" : "unannounced"} ${db}`;
  const a = await browser.open(`signout.html?db=${db}`);
  const b = await browser.open(`signout.html?db=${db}${announced ? "" : "&nobc=1"}`);
  await b.evaluate("window.start()", 5000);
  for (let i = 0; (await a.evaluate<number>("window.stored()", 5000)) === 0; i++) {
    if (i > 100) throw new Error(`${label}: tab B never stored a result`);
    await sleep(20);
  }
  const before = await b.evaluate<number>("window.attempts()", 5000);

  await a.evaluate("window.clear()", 5000);
  const atOnce = await a.evaluate<number>("window.stored()", 5000);
  await sleep(400);
  const later = await a.evaluate<number>("window.stored()", 5000);
  const during = (await b.evaluate<number>("window.attempts()", 5000)) - before;

  check(atOnce === 0, `${label}: nothing stored when clear() returned (${atOnce})`);
  check(later === 0, `${label}: nothing stored 400 ms later (${later}, tab B made ${during} more attempts)`);
  check(during > 0, `${label}: tab B kept trying to write after the sign-out`);
  if (announced) {
    // Tab B heard of the sign-out: its next sign-in writes again.
    await b.evaluate("window.signIn()", 5000);
    await b.evaluate("window.set(1)", 5000);
    check((await a.evaluate<number>("window.stored()", 5000)) > 0, `${label}: tab B stores again after it signs in`);
  }
  await a.close();
  await b.close();
}

await inBrowser(["signout"], async (browser) => {
  for (let i = 0; i < ROUNDS; i++) {
    await round(browser, `announced${i}`, true);
    await round(browser, `unannounced${i}`, false);
  }
});
