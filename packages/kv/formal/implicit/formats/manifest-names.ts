/**
 * Two parsers read the manifest names in `m/`: `manifestNumbers`
 * (recovery, open, `top`) with `Number(name minus .mft)`, and
 * `reclaimManifests` with `/^(\d+)\.mft(\.crswap)?$/`. Real code, through a
 * listing fs that records what reclaim removes.
 *
 * MN-ROUND   manifestNumbers over the names manifestPath writes, with their
 *            swap files, gives exactly those generations, newest first, so
 *            recovery's `numbers[0]` is the highest and its loops may stop at
 *            the first number at or below a floor
 * MN-AGREE   on those names reclaim reads the same number manifestNumbers
 *            does: it removes a manifest below keepFrom and a swap file at or
 *            below it, and nothing else
 *
 * Every set of up to 4 of the generations 0, 1, 9, 10, 99, 100, 2^31, 2^32,
 * 10^15, 2^53 - 1, then 10k random sets of 1 to 6 safe integers, keepFrom
 * each generation of the set.
 *
 *   npx tsx formal/implicit/formats/manifest-names.ts
 */
import fc from "fast-check";
import { reclaimManifests } from "../../../src/host/reclaim.js";
import type { AsyncFs } from "../../../src/opfs/async-fs.js";
import { asGeneration, type Generation } from "../../../src/seq.js";
import { manifestNumbers, manifestPath } from "../../../src/store/generation.js";
import { fail, pass, SEED } from "./lib.ts";

const EDGES = [0, 1, 9, 10, 99, 100, 2 ** 31, 2 ** 32, 10 ** 15, Number.MAX_SAFE_INTEGER];

function listing(names: readonly string[]): { fs: AsyncFs; removed: string[] } {
  const removed: string[] = [];
  const fs = {
    list: async (dir: string) => (dir === "m" ? [...names] : []),
    remove: async (path: string) => void removed.push(path),
  } as unknown as AsyncFs;
  return { fs, removed };
}

async function check(gens: readonly number[], swapped: readonly boolean[]): Promise<string | undefined> {
  const unique = [...new Set(gens)];
  const names: string[] = [];
  unique.forEach((g, i) => {
    const name = manifestPath(asGeneration(g)).slice("m/".length);
    names.push(name);
    if (swapped[i % swapped.length]) names.push(`${name}.crswap`);
  });
  const { fs } = listing(names);
  const got = await manifestNumbers(fs);
  const want = [...unique].sort((a, b) => b - a);
  if (JSON.stringify(got) !== JSON.stringify(want)) return `MN-ROUND: ${JSON.stringify(names)} read as ${JSON.stringify(got)}, want ${JSON.stringify(want)}`;
  for (const keep of unique) {
    const run = listing(names);
    await reclaimManifests(run.fs, keep as Generation);
    const wantRemoved = names.filter((n) => {
      const g = Number(n.slice(0, n.indexOf(".")));
      return n.endsWith(".crswap") ? g <= keep : g < keep;
    });
    removals += run.removed.length;
    if (JSON.stringify(run.removed.map((p) => p.slice(2)).sort()) !== JSON.stringify(wantRemoved.sort())) {
      return `MN-AGREE: keepFrom ${keep} over ${JSON.stringify(names)} removed ${JSON.stringify(run.removed)}, want ${JSON.stringify(wantRemoved)}`;
    }
  }
  return undefined;
}

let sets = 0;
let removals = 0;
for (let mask = 1; mask < 1 << EDGES.length; mask++) {
  const gens = EDGES.filter((_, i) => mask & (1 << i));
  if (gens.length > 4) continue;
  for (const swapped of [[false], [true], [true, false]]) {
    const why = await check(gens, swapped);
    if (why) fail(why, { gens, swapped });
    sets++;
  }
}
pass(`MN-ROUND, MN-AGREE (exhaustive, ${sets} sets of up to 4 of ${EDGES.length} edge generations, with and without swap files, ${removals} removals)`);

const out = await fc.check(
  fc.asyncProperty(fc.array(fc.integer({ min: 0, max: Number.MAX_SAFE_INTEGER }), { minLength: 1, maxLength: 6 }), fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }), async (gens, swapped) => {
    const why = await check(gens, swapped);
    if (why) throw new Error(why);
  }),
  { numRuns: 10_000, seed: SEED },
);
if (out.failed) fail(String(out.errorInstance instanceof Error ? out.errorInstance.message : out.errorInstance), out.counterexample);
pass(`MN-ROUND, MN-AGREE (property, 10000 runs of 1 to 6 random safe generations, seed ${SEED})`);
