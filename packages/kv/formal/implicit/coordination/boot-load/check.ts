/**
 * `boot` waits for the open's load (src/db.ts, `DbImpl.boot`: "The read
 * settles once the load has, so no load installs its generation after the
 * fallback below"). The open reads the WAL tail and loads the generation it
 * names while recovery checks the folder. When recovery records another
 * generation, the open drops what it loaded and syncs. A load of the old
 * generation that ended after that drop would leave it as the handle's
 * `loaded` generation, holding its run files open until a later catch-up.
 * The first pass named this as not checked.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/boot-load/check.ts
 *
 * Scenario, on real handles (fake-indexeddb, a MemoryFs, an in-process
 * host): a database flushed into two L0 runs, recorded generation G. A
 * power loss is staged by writing manifest G+1 past the WAL head, listing
 * one of G's two runs, which recovery adopts (design.md, "Recovery"). A new
 * handle opens with its open of G's other run held for a delay, so the
 * tail's load of G is still running when recovery returns.
 * Properties, for each delay:
 * - BootWaits: `openDb` resolves only after the delayed open returned;
 * - OpenIsAdopted: once it resolves, the handle holds open exactly the runs
 *   of G+1, the generation IndexedDB records, and none of G's other run;
 * - ReadsAdopted: a get of a key only G's other run holds reads absent.
 * Bound: delays of 0, 1, 2 and 5 turns, and 1, 5, 20 and 50 ms.
 */
import { bytes, deleteWal, turns } from "../support/env.js";
import { ingest, MemoryFs, openHarnessDb } from "../../../../src/testing.js";
import type { OpenFile, ReadFs } from "../../../../src/opfs/async-fs.js";
import { loadGeneration } from "../../../../src/store/generation.js";
import { publishGeneration } from "../../../../src/host/publish.js";
import { asGeneration, asSeq } from "../../../../src/seq.js";

type Delay = { readonly turns: number } | { readonly ms: number };
const DELAYS: readonly Delay[] = [{ turns: 0 }, { turns: 1 }, { turns: 2 }, { turns: 5 }, { ms: 1 }, { ms: 5 }, { ms: 20 }, { ms: 50 }];
const wait = (d: Delay) => ("turns" in d ? turns(d.turns) : new Promise((r) => setTimeout(r, d.ms)));

async function recordedGeneration(name: string): Promise<number> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const r = indexedDB.open(`opfs-lsm-wal/${name}`);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  try {
    const r = db.transaction("meta", "readonly").objectStore("meta").get("generation");
    return await new Promise<number>((resolve, reject) => {
      r.onsuccess = () => resolve(Number(r.result ?? 0));
      r.onerror = () => reject(r.error);
    });
  } finally {
    db.close();
  }
}

async function scenario(n: number, delay: Delay): Promise<string[]> {
  const problems: string[] = [];
  const name = `boot-load-${n}`;
  await deleteWal(name);
  const memory = new MemoryFs();
  const a = await openHarnessDb({ name, fs: memory, maxWalBytes: 1 << 30 });
  await a.put(bytes("a"), bytes("1"));
  await ingest(a);
  await a.put(bytes("b"), bytes("2"));
  await ingest(a);
  await a.close();
  const g = await recordedGeneration(name);
  const meta = await loadGeneration(memory, asGeneration(g));
  if (!meta || meta.runs.length !== 2) return [`setup: generation ${g} has ${meta?.runs.length} runs, not 2`];
  // L0 is newest first: runs[1] holds "a", runs[0] holds "b".
  const [kept, dropped] = [meta.runs[0]!, meta.runs[1]!];
  await publishGeneration(memory, { ...meta, generation: asGeneration(g + 1), runs: [kept], through: asSeq(meta.through + 2) });

  const opened: { path: string; closed: boolean }[] = [];
  let delayedDone = false;
  const wrapFs = (fs: ReadFs): ReadFs => ({
    read: (p, o, l) => fs.read(p, o, l),
    list: (d) => fs.list(d),
    open: async (path): Promise<OpenFile | undefined> => {
      const file = await fs.open(path);
      if (path === dropped.path) {
        await wait(delay);
        delayedDone = true;
      }
      if (!file) return undefined;
      const t = { path, closed: false };
      opened.push(t);
      return { size: file.size, read: (o, l) => file.read(o, l), close: () => ((t.closed = true), file.close()) };
    },
  });
  const b = await openHarnessDb({ name, fs: memory, maxWalBytes: 1 << 30, wrapFs });
  const resolvedAfter = delayedDone;
  const askedDropped = opened.some((t) => t.path === dropped.path);
  const held = new Set(opened.filter((t) => !t.closed).map((t) => t.path));
  const recorded = await recordedGeneration(name);
  const got = await b.get(bytes("a"));
  await b.close();
  const show = JSON.stringify(delay);
  if (recorded !== g + 1) problems.push(`setup ${show}: recovery recorded ${recorded}, not the staged ${g + 1}`);
  if (!askedDropped) problems.push(`setup ${show}: the open never loaded generation ${g}, so nothing raced`);
  if (askedDropped && !resolvedAfter) problems.push(`BootWaits ${show}: openDb resolved while its load of generation ${g} still opened ${dropped.path}`);
  if (held.size !== 1 || !held.has(kept.path)) problems.push(`OpenIsAdopted ${show}: holds [${[...held].join(", ")}], generation ${g + 1} lists [${kept.path}]`);
  if (got !== undefined) problems.push(`ReadsAdopted ${show}: "a", held only by ${dropped.path}, reads ${new TextDecoder().decode(got)}`);
  return problems;
}

let n = 0;
let loadsRaced = 0;
const quiet = console.error;
for (const delay of DELAYS) {
  console.error = () => undefined;
  const problems = await scenario(++n, delay);
  console.error = quiet;
  if (problems.length > 0) {
    for (const p of problems) console.error(p);
    process.exit(1);
  }
  loadsRaced++;
}
console.log(`BootWaits, OpenIsAdopted, ReadsAdopted: hold for ${loadsRaced} delays of the open's load (0 to 5 turns, 1 to 50 ms)`);
process.exit(0);
