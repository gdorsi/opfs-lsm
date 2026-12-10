/**
 * Three spellings of one run file must agree, or the host removes a run a
 * tab reads: the path a manifest records (`levelRunPath`, src/store/levels.ts,
 * from the L0 names `<first>-<last>` of src/host/ingest.ts and the merged
 * names `c<gen>.<i>` of src/host/compact.ts), the path the sweep lists
 * (`listRuns`, src/host/reclaim.ts: `<dir>/<name>` for each `levelOfDir`
 * directory), and the Web Lock a reader holds (`runLock(db, path)`, taken by
 * the read worker's open in src/opfs/read-worker.ts and by the host's
 * `BrowserFs.open` in src/opfs/browser-fs.ts). `reclaimRuns` keeps a run by
 * string equality with the manifest's path, and `removeUnlessOpen` tests the
 * lock named by the listed path, while the tab locks the manifest's.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/file-names/check.ts
 *
 * On BrowserFs over a fake OPFS (tests/fake-opfs.ts) with Node's Web Locks,
 * and a tab's read fs over the read worker run in-process:
 * - SameSpelling: every run the host writes is listed by `listRuns` with
 *   exactly the path the manifest records, and the manifest decodes it at
 *   the level it was written to;
 * - LockedStays: while a tab holds the run open by the manifest's path,
 *   `removeUnlessOpen` of the listed path refuses, and after the close it
 *   removes it;
 * - SweepKeeps: `reclaimRuns(listRuns, liveRuns)` removes exactly the runs
 *   no recorded manifest names;
 * - ManifestSweep: `reclaimManifests(fs, keep)` removes exactly the
 *   manifests below `keep` and the swap files up to it, for every `keep`.
 * Bound: levels 0 to 7, L0 names over seqs 1, 9, 10, 99, 2^32 and
 * 2^53 - 1, merged names over generations 1, 10, 2^53 - 2 and indexes 0, 1,
 * 10 (every combination); manifests and swap files numbered 0 to 5, every
 * subset, every `keep` from 0 to 6.
 */
import { fakeOpfs } from "../../../../tests/fake-opfs.js";
import { BrowserFs } from "../../../../src/opfs/browser-fs.js";
import { openWorkerReadFs } from "../../../../src/opfs/worker-reads.js";
import { checkDbName } from "../../../../src/check.js";
import { installReadWorker, turns } from "../support/env.js";
import { listRuns, reclaimManifests, reclaimRuns } from "../../../../src/host/reclaim.js";
import { levelOfDir, levelRunPath } from "../../../../src/store/levels.js";
import { decodeGeneration, encodeGeneration, manifestPath, type RunMeta } from "../../../../src/store/generation.js";
import { asGeneration, asSeq } from "../../../../src/seq.js";

const problems: string[] = [];
const fail = (p: string) => problems.push(p);

const name = checkDbName("file-names");
const origin = fakeOpfs() as unknown as FileSystemDirectoryHandle;
Object.defineProperty(navigator, "storage", { value: { getDirectory: async () => origin }, configurable: true });
await installReadWorker();
const parent = origin.getDirectoryHandle("opfs-lsm", { create: true });

async function folder(): Promise<BrowserFs> {
  return new BrowserFs(await (await parent).getDirectoryHandle(name, { create: true }), name, "writable");
}

/** Whether `removeUnlessOpen` removes `path` within a few turns: a tab's close reaches the read worker a message later. */
async function removedSoon(fs: BrowserFs, path: string): Promise<boolean> {
  for (let i = 0; i < 20; i++) {
    if (await fs.removeUnlessOpen(path)) return true;
    await turns(1);
  }
  return false;
}

async function write(fs: BrowserFs, path: string): Promise<void> {
  const w = await fs.create(path);
  await w.write(Uint8Array.of(1, 2, 3));
  await w.finish();
}

const MAX = Number.MAX_SAFE_INTEGER;
const l0Names: string[] = [];
for (const first of [1, 9, 10, 99, 2 ** 32, MAX]) for (const last of [1, 9, 10, 99, 2 ** 32, MAX]) if (last >= first) l0Names.push(`${first}-${last}`);
const mergedNames: string[] = [];
for (const g of [1, 10, MAX - 1]) for (const i of [0, 1, 10]) mergedNames.push(`c${g + 1}.${i}`);

/** A leveled run holds keys, so it gets a one-key range of its own: run `i` holds the key `[i >> 8, i & 255]`. */
const runMeta = (path: string, level: number, i: number): RunMeta => {
  const key = Uint8Array.of(i >> 8, i & 255);
  const range = level > 0 ? { smallest: key, largest: key } : undefined;
  return { path, level, bytes: 3, marksThrough: asSeq(0), index: new Uint8Array(0), refs: new Uint8Array(0), range, entries: 0 } as unknown as RunMeta;
};

let runChecks = 0;
{
  const fs = await folder();
  const tab = openWorkerReadFs(name, parent);
  const written: { path: string; level: number }[] = [];
  for (const name of l0Names) written.push({ path: levelRunPath(0, name), level: 0 });
  for (let level = 1; level <= 7; level++) for (const name of mergedNames) written.push({ path: levelRunPath(level, name), level });
  for (const w of written) await write(fs, w.path);
  const listed = await listRuns(fs);
  const listedSet = new Set(listed);
  for (const w of written) if (!listedSet.has(w.path)) fail(`SameSpelling: ${w.path} written, listed as none of ${listed.length} paths`);
  if (listed.length !== written.length) fail(`SameSpelling: ${written.length} runs written, ${listed.length} listed`);
  for (const p of listed) {
    const dir = p.slice(0, p.indexOf("/"));
    if (levelOfDir(dir) === undefined) fail(`SameSpelling: ${p} listed from a directory levelOfDir refuses`);
  }
  const meta = decodeGeneration(
    encodeGeneration({ generation: asGeneration(1), runs: written.map((w, i) => runMeta(w.path, w.level, i)), through: asSeq(0), marks: [] } as never),
  );
  meta.runs.forEach((r, i) => {
    if (r.path !== written[i]!.path || r.level !== written[i]!.level) fail(`SameSpelling: ${written[i]!.path} at level ${written[i]!.level} decodes as ${r.path} at ${r.level}`);
  });

  for (const w of written) {
    const held = await tab.open(w.path);
    if (!held) {
      fail(`LockedStays: the tab could not open ${w.path}`);
      continue;
    }
    if (await fs.removeUnlessOpen(listed.find((p) => p === w.path)!)) fail(`LockedStays: the sweep removed ${w.path} while a tab held it`);
    held.close();
    if (!(await removedSoon(fs, w.path))) fail(`LockedStays: the sweep could not remove ${w.path} once the tab closed it`);
    await write(fs, w.path);
    runChecks++;
  }
  const keep = written.filter((_, i) => i % 3 === 0).map((w) => w.path);
  await reclaimRuns(fs, await listRuns(fs), keep);
  const left = new Set(await listRuns(fs));
  for (const w of written) {
    const kept = keep.includes(w.path);
    if (kept !== left.has(w.path)) fail(`SweepKeeps: ${w.path} ${kept ? "named by the manifest and removed" : "named by none and kept"}`);
  }
}

let manifestChecks = 0;
const N = 6;
for (let mask = 0; mask < 1 << (2 * N); mask++) {
  for (let keep = 0; keep <= N; keep++) {
    const fs = new BrowserFs(fakeOpfs() as unknown as FileSystemDirectoryHandle, name, "writable");
    const files: { name: string; n: number; swap: boolean }[] = [];
    for (let n = 0; n < N; n++) {
      if (mask & (1 << n)) files.push({ name: manifestPath(asGeneration(n)), n, swap: false });
      if (mask & (1 << (N + n))) files.push({ name: `${manifestPath(asGeneration(n))}.crswap`, n, swap: true });
    }
    for (const f of files) await write(fs, f.name);
    await reclaimManifests(fs, asGeneration(keep));
    const left = new Set((await fs.list("m")).map((x) => `m/${x}`));
    for (const f of files) {
      const stays = f.swap ? f.n > keep : f.n >= keep;
      if (stays !== left.has(f.name)) fail(`ManifestSweep: keep ${keep}: ${f.name} ${stays ? "removed" : "kept"}`);
    }
    manifestChecks++;
  }
}

if (problems.length > 0) {
  for (const p of problems.slice(0, 10)) console.error(p);
  process.exit(1);
}
console.log(`SameSpelling, LockedStays, SweepKeeps: hold for ${runChecks} run paths over levels 0 to 7`);
console.log(`ManifestSweep: holds for ${manifestChecks} folders (every subset of manifests and swap files 0 to ${N - 1}, every keep 0 to ${N})`);
