/**
 * A handle's run-file bookkeeping (src/db.ts): `Layers.refs` counts the
 * holders of one generation's runs (the `installed` and `loaded` slots,
 * each view, each live scan or count, each get that waits for a page),
 * `Run.layers` counts the `Layers` that list a run, and `runs` maps a path
 * to its one open run. Nothing checks that these counts stay in step with
 * the files: a release too few keeps a run open, so the host can never
 * remove it; one too many closes a file a reader still uses, or drops the
 * map entry of another open of the same path.
 *
 * Run: pnpm --filter @opfs-lsm/kv exec tsx formal/implicit/coordination/run-files/check.ts
 *
 * Real handles (fake-indexeddb, a shared MemoryFs, one in-process host,
 * BroadcastChannel on), each reading runs through an fs that records every
 * file it opens. Random rounds of calls in flight at once over two handles:
 * puts and batches, flushes, gets and getManys on a cold cache, counts, range
 * iterators left open, read further, ended by `return()` or run to the end,
 * views that leave a snapshot iterator open past their callback, syncs,
 * a full-range delete, a close and reopen. Properties:
 * - NoReadAfterClose: no read reaches a file after the handle closed it;
 * - CloseOnce: the handle closes each file it opened at most once;
 * - OnePerPath: between rounds, a handle has at most one file open per path;
 * - OpenIsInstalled: every 8 rounds and at the end, with every iterator
 *   ended and each handle synced, a handle holds open exactly the runs of
 *   the generation IndexedDB records: no file left by the open's head start
 *   or its first load (`boot`), by a load that lost a race, or by a view;
 * - AllClosed: once every iterator ended and the handles closed, every file
 *   they opened is closed.
 * Evidence, not proof: FORMAL_RUNFILES_SEEDS (default 200) seeds of
 * FORMAL_RUNFILES_ROUNDS (default 40) rounds.
 */
import { bytes, deleteWal, turns } from "../support/env.js";
import { ClosedError, type Db, type Entry } from "../../../../src/index.js";
import { ingest, MemoryFs, openHarnessDb } from "../../../../src/testing.js";
import type { OpenFile, ReadFs } from "../../../../src/opfs/async-fs.js";
import { loadGeneration } from "../../../../src/store/generation.js";
import { asGeneration } from "../../../../src/seq.js";

const SEEDS = Number(process.env.FORMAL_RUNFILES_SEEDS ?? 200);
const ROUNDS = Number(process.env.FORMAL_RUNFILES_ROUNDS ?? 40);

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Tracked = { readonly path: string; readonly handle: string; closes: number; reads: number };

class TrackingFs implements ReadFs {
  constructor(
    private readonly inner: ReadFs,
    private readonly handle: string,
    private readonly files: Tracked[],
    private readonly problems: string[],
  ) {}

  read(path: string, offset: number, length: number) {
    return this.inner.read(path, offset, length);
  }

  list(dir: string) {
    return this.inner.list(dir);
  }

  async open(path: string): Promise<OpenFile | undefined> {
    const file = await this.inner.open(path);
    if (!file) return undefined;
    const t: Tracked = { path, handle: this.handle, closes: 0, reads: 0 };
    this.files.push(t);
    return {
      size: file.size,
      read: (offset, length) => {
        if (t.closes > 0) this.problems.push(`NoReadAfterClose: ${t.handle} read ${path} at ${offset} after closing it`);
        t.reads++;
        return file.read(offset, length);
      },
      close: () => {
        t.closes++;
        if (t.closes > 1) this.problems.push(`CloseOnce: ${t.handle} closed ${path} ${t.closes} times`);
        file.close();
      },
    };
  }
}

const VALUE = 3000;
const value = (n: number) => {
  const v = new Uint8Array(VALUE);
  v.fill(n & 255);
  v[0] = n >>> 8;
  return v;
};
const key = (n: number) => bytes(`k${String(n).padStart(3, "0")}`);

const totals = { rounds: 0, files: 0, reads: 0, iterators: 0, probes: 0, probedRuns: 0 };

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


async function run(seed: number): Promise<string[]> {
  const random = rng(seed);
  const pick = <T>(xs: readonly T[]) => xs[Math.floor(random() * xs.length)]!;
  const name = `run-files-${seed}`;
  await deleteWal(name);
  const memory = new MemoryFs();
  const files: Tracked[] = [];
  const problems: string[] = [];
  let opens = 0;
  const labels: string[] = [];
  const open = (i: number) => {
    const label = `h${i}.${++opens}`;
    labels[i] = label;
    return openHarnessDb({
      name,
      fs: memory,
      cacheBytes: 1,
      maxWalBytes: 1 << 30,
      wrapFs: (fs) => new TrackingFs(fs, label, files, problems),
    });
  };
  const handles: (Db | undefined)[] = [await open(0), await open(1)];
  const iterators: AsyncIterator<Entry>[] = [];
  let id = 0;
  const expected = (err: unknown) => {
    if (!(err instanceof ClosedError)) problems.push(`unexpected: ${String(err)}`);
  };
  const consume = async (it: AsyncIterator<Entry>, n: number) => {
    for (let i = 0; i < n; i++) if ((await it.next()).done) return;
  };
  const call = (i: number): Promise<unknown> => {
    const db = handles[i];
    if (!db) return Promise.resolve();
    const k = () => key(Math.floor(random() * 40));
    const roll = random();
    if (roll < 0.2)
      return db
        .batch((tx) => {
          for (let n = 1 + Math.floor(random() * 6); n > 0; n--) tx.put(k(), value(++id));
          if (random() < 0.2) tx.deleteRange({ start: key(10), endExclusive: key(14) });
        })
        .catch(expected);
    if (roll < 0.32) return ingest(db).catch(expected);
    if (roll < 0.42) return db.get(k()).catch(expected);
    if (roll < 0.5) return db.getMany([k(), k(), k()]).catch(expected);
    if (roll < 0.56) return db.count({ start: key(5), endExclusive: key(30) }).catch(expected);
    if (roll < 0.68) {
      const it = db.range(pick([undefined, { reverse: true }, { start: key(8), limit: 6 }]))[Symbol.asyncIterator]();
      iterators.push(it);
      totals.iterators++;
      return consume(it, Math.floor(random() * 3)).catch(expected);
    }
    if (roll < 0.78)
      return db
        .view(async (snap) => {
          await snap.getMany([k(), k()]);
          const it = snap.range({ reverse: random() < 0.5 })[Symbol.asyncIterator]();
          iterators.push(it);
          totals.iterators++;
          await consume(it, 1);
        })
        .catch(expected);
    if (roll < 0.86 && iterators.length > 0) {
      const it = iterators[Math.floor(random() * iterators.length)]!;
      const end = random() < 0.5;
      if (end) iterators.splice(iterators.indexOf(it), 1);
      return (end ? (random() < 0.5 ? it.return!() : consume(it, 1000)) : consume(it, 2)).catch(expected);
    }
    if (roll < 0.92) return db.sync().catch(expected);
    if (roll < 0.95) return db.batch((tx) => tx.deleteRange({})).catch(expected);
    handles[i] = undefined;
    return db
      .close()
      .then(() => open(i))
      .then((again) => void (handles[i] = again))
      .catch(expected);
  };
  /** With no iterator and no call in flight, a synced handle holds open exactly the runs of the recorded generation. */
  const quietProbe = async (round: number) => {
    for (const it of iterators.splice(0)) await it.return!().catch(expected);
    for (const db of handles) await db?.sync().catch(expected);
    await turns(4);
    const generation = await recordedGeneration(name);
    const meta = generation === 0 ? undefined : await loadGeneration(memory, asGeneration(generation));
    const runs = new Set((meta?.runs ?? []).map((r) => r.path));
    handles.forEach((db, i) => {
      if (!db) return;
      const held = new Set(files.filter((f) => f.handle === labels[i] && f.closes === 0).map((f) => f.path));
      const extra = [...held].filter((p) => !runs.has(p));
      const missing = [...runs].filter((p) => !held.has(p));
      if (extra.length > 0 || missing.length > 0) {
        problems.push(`OpenIsInstalled: after round ${round}, ${labels[i]} holds ${extra.length} files outside generation ${generation} (${extra.join(", ")}) and lacks ${missing.length} of its runs`);
      }
    });
    totals.probes++;
    totals.probedRuns += runs.size * handles.filter(Boolean).length;
  };
  for (let round = 0; round < ROUNDS && problems.length === 0; round++) {
    const calls: Promise<unknown>[] = [];
    for (let c = 1 + Math.floor(random() * 4); c > 0; c--) calls.push(call(Math.floor(random() * 2)));
    await turns(Math.floor(random() * 4));
    await Promise.all(calls);
    await turns(4);
    totals.rounds++;
    const open = new Map<string, number>();
    for (const f of files) if (f.closes === 0) open.set(`${f.handle} ${f.path}`, (open.get(`${f.handle} ${f.path}`) ?? 0) + 1);
    for (const [what, n] of open) if (n > 1) problems.push(`OnePerPath: ${what} open ${n} times after round ${round}`);
    if (round % 8 === 7) await quietProbe(round);
  }
  await quietProbe(ROUNDS);
  for (const it of iterators.splice(0)) await it.return!().catch(expected);
  for (const db of handles) await db?.close().catch(expected);
  await turns(10);
  for (const f of files) if (f.closes === 0) problems.push(`AllClosed: ${f.handle} left ${f.path} open (${f.reads} reads)`);
  totals.files += files.length;
  totals.reads += files.reduce((n, f) => n + f.reads, 0);
  return problems;
}

const quiet = console.error;
for (let seed = 1; seed <= SEEDS; seed++) {
  console.error = () => undefined;
  const problems = await run(seed);
  console.error = quiet;
  if (problems.length > 0) {
    console.error(`seed ${seed}:`);
    for (const p of problems.slice(0, 8)) console.error(`  ${p}`);
    process.exit(1);
  }
}
if (totals.files === 0 || totals.reads === 0 || totals.probedRuns === 0) {
  console.error(`the workload opened ${totals.files} files and read ${totals.reads} blocks: it checks nothing`);
  process.exit(1);
}
console.log(
  `NoReadAfterClose, CloseOnce, OnePerPath, OpenIsInstalled, AllClosed: hold over ${SEEDS} seeds, ${totals.rounds} rounds, ${totals.probes} quiet probes over ${totals.probedRuns} held runs, ${totals.files} files opened, ${totals.reads} reads, ${totals.iterators} iterators`,
);
process.exit(0);
