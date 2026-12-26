/**
 * A3. Whatever two tabs save of one document, in any order and with any
 * compactions, a later load holds every change of both. automerge-repo's
 * compaction saves a snapshot and then removes the chunks its tab knows, so
 * this rests on kv making each `save` durable before the `remove`s after it
 * and on a remove reaching only the key it names, never a chunk the other
 * tab wrote meanwhile.
 *
 * promises.test.ts checks one schedule. This draws IMPLICIT_AM_RUNS (default
 * 30) schedules of 16 steps from seed IMPLICIT_AM_SEED with mulberry32: a
 * small or large change in either tab (a large one makes the next save
 * compact), a flush of either tab, and a kv sync of either tab. Evidence, not
 * proof. IMPLICIT_AM_MUTANT=1 makes `remove` drop the whole chunk type of the
 * key it names, the loss a range remove would cause, to show the check sees it.
 */
import "fake-indexeddb/auto";
import { Repo, type AutomergeUrl, type DocHandle } from "@automerge/automerge-repo";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { kvStorage } from "../../src/index.ts";

type Doc = { items: string[] };
const runs = Number(process.env.IMPLICIT_AM_RUNS ?? 30);
const seed = Number(process.env.IMPLICIT_AM_SEED ?? 20261129);

function mulberry32(state: number): () => number {
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

async function open(name: string) {
  const db = await openHarnessDb({ name, forceMemory: true });
  const storage = kvStorage(db);
  if (process.env.IMPLICIT_AM_MUTANT) storage.remove = (key) => storage.removeRange(key.slice(0, 2));
  const repo = new Repo({ storage, network: [] });
  const close = async () => {
    await repo.shutdown();
    await db.close();
  };
  return { db, repo, close };
}

const compactions = { saves: 0, compacted: 0 };
for (let run = 0; run < runs; run++) {
  const rand = mulberry32(seed + run);
  const name = `implicitam${process.pid}r${run}`;
  const a = await open(name);
  // A snapshot over 1 KiB, so a small change saves as an incremental chunk and a large one leads to a compaction.
  const seedItems = Array.from({ length: 200 }, (_, i) => `seed ${i}`);
  const created = a.repo.create<Doc>({ items: seedItems });
  const url: AutomergeUrl = created.url;
  await a.repo.flush();
  const b = await open(name);
  await b.db.sync();
  const tabs: { name: string; tab: typeof a; handle: DocHandle<Doc> }[] = [
    { name: "a", tab: a, handle: created },
    { name: "b", tab: b, handle: await b.repo.find<Doc>(url) },
  ];
  for (const t of tabs) {
    t.tab.repo.storageSubsystem?.on("doc-compacted", () => compactions.compacted++);
    t.tab.repo.storageSubsystem?.on("doc-saved", () => compactions.saves++);
  }
  const written = new Set(seedItems);
  const steps: string[] = [];
  for (let step = 0; step < 16; step++) {
    const t = tabs[Math.floor(rand() * 2)]!;
    const op = rand();
    if (op < 0.45) {
      const n = rand() < 0.25 ? 60 : 1;
      const items = Array.from({ length: n }, (_, i) => `${t.name}${step}.${i}`);
      t.handle.change((d) => void d.items.push(...items));
      for (const item of items) written.add(item);
      steps.push(`${t.name} change ${n}`);
    } else if (op < 0.85) {
      await t.tab.repo.flush();
      steps.push(`${t.name} flush`);
    } else {
      await t.tab.db.sync();
      steps.push(`${t.name} sync`);
    }
  }
  await Promise.all(tabs.map((t) => t.tab.repo.flush()));
  await Promise.all(tabs.map((t) => t.tab.close()));

  const c = await open(name);
  await c.db.sync();
  let items: Set<string>;
  try {
    items = new Set((await c.repo.find<Doc>(url)).doc()?.items);
  } catch (err) {
    console.error(`A3 violated on run ${run}: a reload found no document (${String(err)}); steps: ${steps.join("; ")}`);
    process.exit(1);
  }
  await c.close();
  const lost = [...written].filter((i) => !items.has(i));
  if (lost.length > 0) {
    console.error(`A3 violated on run ${run}: a reload lost ${lost.length} items, first ${lost.slice(0, 5).join(", ")}; steps: ${steps.join("; ")}`);
    process.exit(1);
  }
}
console.log(`A3: HOLDS over ${runs} schedules, seed ${seed}; ${compactions.saves} incremental saves and ${compactions.compacted} compactions`);
