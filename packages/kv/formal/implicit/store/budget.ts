/**
 * BU1-BU4 differential: the real `hostBudget` is the formula budget.z3.py
 * proves things about, and its outputs keep BU1-BU4.
 *
 * Exhaustive over every whole-byte budget from 8 MiB to 70 MiB (past 64 MiB
 * flushRunBytes is fixed and the formula only shifts), the formula computed
 * in exact integer arithmetic. Then 200k random budgets, fractional ones
 * and ones up to 1e300, plus Infinity, checked for BU1-BU4 directly (JS
 * doubles, property evidence).
 *
 *   npx tsx formal/implicit/store/budget.ts
 */
import { hostBudget } from "../../../src/host/budget.js";

const KiB = 1024;
const MiB = 1024 * KiB;

function fail(msg: string): never {
  console.error(`VIOLATION ${msg}`);
  process.exit(1);
}

/** budget.z3.py's formula for a whole-byte budget >= 8 MiB, in integers. */
function model(budget: number) {
  const b = budget - (budget % 128);
  const F = (7 * Math.min(b, 64 * MiB)) / 128;
  const merge = b - MiB - 10 * F;
  const S = Math.min(49, Math.floor(merge / (2 * 64 * KiB + 16 * KiB)));
  const q = Math.floor((merge - 16 * KiB * S) / (2 * S * 32 * KiB));
  const C = Math.min(256 * KiB, Math.max(64 * KiB, 32 * KiB * q));
  return { chunkBytes: C, tailBytes: Math.min(128 * KiB, C), maxSources: S, flushRunBytes: F, l0StopRuns: S - 1 };
}

function bu(b: number): void {
  const h = hostBudget(b);
  const at = `budget ${b}: ${JSON.stringify(h)}`;
  if (!(h.maxSources >= 18 && h.maxSources <= 49 && Number.isInteger(h.maxSources))) fail(`BU1 Sources: ${at}`);
  if (!(h.chunkBytes >= 64 * KiB && h.chunkBytes <= 256 * KiB && h.chunkBytes % (32 * KiB) === 0 && h.tailBytes <= h.chunkBytes)) fail(`BU2 Window: ${at}`);
  if (!(h.l0StopRuns >= 4)) fail(`BU3 Stop: ${at}`);
  const used = MiB + 10 * h.flushRunBytes + h.maxSources * (2 * h.chunkBytes + 16 * KiB);
  if (!(used <= Math.max(8 * MiB, b))) fail(`BU4 Budget: ${at} uses ${used}`);
}

const started = Date.now();
let n = 0;
for (let b = 8 * MiB; b <= 70 * MiB; b++) {
  const h = hostBudget(b);
  const m = model(b);
  if (h.chunkBytes !== m.chunkBytes || h.tailBytes !== m.tailBytes || h.maxSources !== m.maxSources || h.flushRunBytes !== m.flushRunBytes || h.l0StopRuns !== m.l0StopRuns) {
    fail(`model: budget ${b}: hostBudget ${JSON.stringify(h)}, formula ${JSON.stringify(m)}`);
  }
  if (b % 997 === 0) bu(b);
  n++;
}
let state = 20261129;
const rand = () => {
  state ^= state << 13;
  state ^= state >>> 17;
  state ^= state << 5;
  return (state >>> 0) / 2 ** 32;
};
const odd = [Number.POSITIVE_INFINITY, Number.MAX_VALUE, 2 ** 53, 2 ** 53 + 2, 8 * MiB, 8 * MiB + 0.5, 64 * MiB - 1e-7, 1, 0.1, -5];
for (const b of odd) bu(b);
for (let i = 0; i < 200_000; i++) {
  const b = i % 4 === 0 ? 8 * MiB + rand() * 56 * MiB : i % 4 === 1 ? 8 * MiB * 2 ** (rand() * 40) : i % 4 === 2 ? 10 ** (7 + rand() * 293) : 8 * MiB + Math.floor(rand() * 64 * MiB) + rand();
  bu(b);
}
console.log(`budget: hostBudget is the formula on ${n} whole-byte budgets, BU1-BU4 hold on 200k+ more (${((Date.now() - started) / 1000).toFixed(1)} s)`);
