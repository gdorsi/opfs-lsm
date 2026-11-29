/**
 * PC1-PC3: the page cache's accounting and what a lookup hands back, driven
 * through the real `PageCache` under every interleaving of lookups, hits,
 * loads that land or fail in any order, run drops, and reads inside a
 * ReadSet.
 *
 *   PC1 Accounting: after every step, `resident` is the sum of the entries'
 *       bytes, each queue's byte count is the sum of its entries, every entry
 *       sits in exactly the queue it names, every queued key has an entry,
 *       and `resident` stays within the budget.
 *   PC2 Values: a lookup returns the value loaded for that very key (a page's
 *       bytes are a function of its run and block, so this is "a cached page
 *       equals the bytes on disk"), or a Miss; and once a run is dropped, no
 *       load started before the drop puts an entry back.
 *   PC3 One load: a key has at most one load in flight; a second lookup of
 *       it while the first loads shares that load.
 *
 * Bound: a fast-check property (evidence) over sequences of up to 60 steps,
 * 3 runs x 4 pages plus each run's Bloom filter slot, sizes 0 to 1.2x the
 * budget, budgets 0, 1000 and 4000.
 *
 *   npx tsx formal/implicit/store/page-cache.ts
 */
import fc from "fast-check";
import { ReadSet, Miss } from "../../../src/store/cursor.js";
import { metaKey, pageKey, PageCache, type Admit } from "../../../src/store/page-cache.js";

type Entry = { value: unknown; bytes: number; queue: Admit; hit: boolean };
type Inner = {
  entries: Map<number, Entry>;
  loading: Map<number, Promise<unknown>>;
  queues: Record<Admit, Set<number>>;
  queueBytes: Record<Admit, number>;
  resident: number;
};

type Step =
  | { t: "lookup"; run: number; page: number; admit: Admit; size: number; held: boolean }
  | { t: "land"; pick: number; fails: boolean }
  | { t: "drop"; run: number };

class Violation extends Error {}

function accounting(cache: PageCache): void {
  const c = cache as unknown as Inner;
  let sum = 0;
  const per: Record<Admit, number> = { probation: 0, main: 0, meta: 0 };
  for (const [key, e] of c.entries) {
    sum += e.bytes;
    per[e.queue] += e.bytes;
    for (const q of ["probation", "main", "meta"] as const) {
      if (c.queues[q].has(key) !== (q === e.queue)) throw new Violation(`PC1: key ${key} names queue ${e.queue}, queue ${q} ${c.queues[q].has(key) ? "holds" : "lacks"} it`);
    }
  }
  for (const q of ["probation", "main", "meta"] as const) {
    for (const key of c.queues[q]) if (!c.entries.has(key)) throw new Violation(`PC1: queue ${q} holds key ${key} with no entry`);
    if (c.queueBytes[q] !== per[q]) throw new Violation(`PC1: queue ${q} counts ${c.queueBytes[q]} bytes, its entries hold ${per[q]}`);
  }
  if (c.resident !== sum) throw new Violation(`PC1: resident ${c.resident}, entries hold ${sum}`);
  if (c.resident > cache.budget) throw new Violation(`PC1: resident ${c.resident} over the budget ${cache.budget}`);
}

const settle = () => new Promise((r) => setImmediate(r));

async function run(budget: number, steps: readonly Step[]): Promise<void> {
  const cache = new PageCache(budget);
  const runIds = [cache.nextRunId(), cache.nextRunId(), cache.nextRunId()];
  /** A loaded value names its key and its load, so a value under another key, or from a load the drop forgot, shows. */
  let loads = 0;
  const pending: { key: number; resolve: () => void; reject: () => void }[] = [];
  const inFlight = new Map<number, number>();
  /** The drops so far, and how many there had been when each load started. */
  let epoch = 0;
  const startedAt = new Map<number, number>();
  const dropEpoch = new Map<number, number>();
  const runOf = (key: number) => Math.floor(key / 0x1000000);
  for (const s of steps) {
    if (s.t === "lookup") {
      const runId = runIds[s.run]!;
      const key = s.page === 4 ? metaKey(runId) : pageKey(runId, s.page);
      const load = () => {
        if ((inFlight.get(key) ?? 0) > 0) throw new Violation(`PC3: a second load of key ${key} while one is in flight`);
        inFlight.set(key, 1);
        const id = loads++;
        startedAt.set(id, epoch);
        return new Promise<{ value: unknown; bytes: number }>((resolve, reject) => {
          pending.push({
            key,
            resolve: () => resolve({ value: { key, id }, bytes: s.size }),
            reject: () => reject(new Error("load failed")),
          });
        });
      };
      const read = () => cache.lookup(key, s.admit, load);
      const got = s.held ? new ReadSet().attempt(read) : read();
      if (got instanceof Miss) got.ready.catch(() => undefined);
      else if ((got as { key: number }).key !== key) throw new Violation(`PC2: lookup of key ${key} returned the value of key ${(got as { key: number }).key}`);
    } else if (s.t === "land") {
      if (pending.length === 0) continue;
      const [p] = pending.splice(s.pick % pending.length, 1);
      inFlight.set(p!.key, 0);
      if (s.fails) p!.reject();
      else p!.resolve();
      await settle();
    } else {
      const runId = runIds[s.run]!;
      cache.dropRun(runId);
      epoch++;
      dropEpoch.set(runId, epoch);
      // The drop forgets the loads in flight: a later lookup starts a new one.
      for (const p of pending) if (runOf(p.key) === runId) inFlight.set(p.key, 0);
      const c = cache as unknown as Inner;
      for (const key of c.entries.keys()) if (runOf(key) === runId) throw new Violation(`PC2: key ${key} still resident after its run was dropped`);
    }
    accounting(cache);
    for (const [key, e] of (cache as unknown as Inner).entries) {
      const { id } = e.value as { key: number; id: number };
      if (startedAt.get(id)! < (dropEpoch.get(runOf(key)) ?? 0)) throw new Violation(`PC2: key ${key} holds load ${id}, started before its run was dropped`);
    }
  }
  for (const p of pending.splice(0)) p.resolve();
  await settle();
  accounting(cache);
}

const seed = Number(process.env.FORMAL_CACHE_SEED ?? 20261129);
const runs = Number(process.env.FORMAL_CACHE_RUNS ?? 3000);
const stepArb = (budget: number): fc.Arbitrary<Step> =>
  fc.oneof(
    {
      weight: 5,
      arbitrary: fc.record({
        t: fc.constant("lookup" as const),
        run: fc.nat(2),
        page: fc.nat(4),
        admit: fc.constantFrom<Admit>("probation", "main", "meta"),
        size: fc.oneof(fc.integer({ min: 0, max: Math.max(1, budget) }), fc.constant(Math.ceil(budget * 1.2) + 1)),
        held: fc.boolean(),
      }),
    },
    { weight: 4, arbitrary: fc.record({ t: fc.constant("land" as const), pick: fc.nat(10), fails: fc.nat(5).map((n) => n === 0) }) },
    { weight: 1, arbitrary: fc.record({ t: fc.constant("drop" as const), run: fc.nat(2) }) },
  );
try {
  await fc.assert(
    fc.asyncProperty(
      fc.constantFrom(0, 1000, 4000).chain((budget) => fc.tuple(fc.constant(budget), fc.array(stepArb(budget), { minLength: 1, maxLength: 60, size: "max" }))),
      async ([budget, steps]) => run(budget, steps),
    ),
    { seed, numRuns: runs },
  );
} catch (err) {
  const found = err instanceof Violation ? err : err instanceof Error && err.cause instanceof Violation ? err.cause : undefined;
  console.error(found ? `VIOLATION ${found.message}\n${String(err instanceof Error ? err.message : "").split("\n").slice(0, 4).join("\n")}` : err);
  process.exit(1);
}
console.log(`page-cache: PC1-PC3 hold, ${runs} runs, seed ${seed}`);
