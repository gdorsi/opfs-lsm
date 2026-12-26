/**
 * The sync runs' bookkeeping against a model of TanStack's sync transactions,
 * under interleavings a live query cannot force: views held open at random,
 * change events delivered late, spurious gaps, loads of the same options
 * object again, unloads mid-load.
 *
 * The model holds TanStack's synced rows: `begin` opens a transaction, a
 * snapshot transaction replaces every row, `write` stages, `commit` applies.
 * Every call is forwarded to a real TanStack collection too, and its rows must
 * equal the model's after every step, which ties the model to TanStack.
 *
 * On-demand (DemandRun). `synced` and the live demands are read from the
 * running code (Map.prototype.set is wrapped to find them). After every step:
 * - D1 `synced` holds exactly the rows TanStack holds, each the same document;
 * - D2 each `synced` row is the document's stored value at the row's seq;
 * - D3 a row at or below the last delivered seq D is the document's value at
 *   D: no delivered change to a held row was skipped;
 * - D4 while no snapshot read past D has run, for each loaded demand, every
 *   document its reads owe at D is held: every match of an unlimited read,
 *   every match of a limited read with no boundary, and every match strictly
 *   before the boundary of a limited one, whether a load or `bound()` set it;
 * - D5 a load that resolves leaves its demand loaded, or out of the live demands,
 *   never loading;
 * - D6 TanStack never gets a delete for a key it does not hold (for the eager
 *   run too, while no change was missed).
 * Once everything settles:
 * - D7 every held row is one some live demand keeps (its where, and its
 *   boundary when it has one): eviction leaves no row behind;
 * - D8 every load resolved and the run never failed.
 * D3 and D4 assume no change was missed, so after an append replaced by a gap
 * they are checked only once everything settles, when the gap's reread has
 * landed.
 *
 * Eager (EagerRun). After every step:
 * - E1 TanStack's rows are the stored documents at some seq, or none before
 *   the first load lands: never a mix of two states.
 * Once everything settles:
 * - E2 TanStack's rows are the stored documents now, and the run is ready.
 *
 * Evidence, not proof: IMPLICIT_SYNC_TRIALS (default 300) trials of
 * IMPLICIT_SYNC_STEPS (default 40) steps over 6 ids, seed IMPLICIT_SYNC_SEED.
 * Microtask timing is not replayed by the seed; a failure prints its last
 * IMPLICIT_SYNC_TRACE (default 60) steps, with the run's sync writes and
 * snapshot seqs under IMPLICIT_SYNC_LOG=1.
 */
import "fake-indexeddb/auto";
import { collection, defineSchema, openDocStore, type CollectionChange, type JsonDoc } from "@opfs-lsm/docstore";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { compileSingleRowExpression, createCollection, IR, makeComparator, toBooleanPredicate, type LoadSubsetOptions } from "@tanstack/db";
import { docstoreCollectionOptions } from "../../src/index.ts";
import { loadReads, planRead } from "../../src/plan.ts";

type Doc = { id: string; g: boolean; n: number | null };
type Row = { seq: number; doc: JsonDoc };
type Boundary = { order: unknown; value: unknown };
type DemandState = { kind: "loading" } | { kind: "loaded"; at: number; boundary: Boundary | undefined };
type Demand = { options: LoadSubsetOptions; state: DemandState };
type Message = { type: "insert" | "update"; value: JsonDoc } | { type: "delete"; key: string };

const schema = defineSchema({ version: 1, collections: { docs: collection<Doc>().index("byN", "n").index("byGN", ["g", "n"]) } });

const TRIALS = Number(process.env.IMPLICIT_SYNC_TRIALS ?? 300);
const STEPS = Number(process.env.IMPLICIT_SYNC_STEPS ?? 40);
const SEED = Number(process.env.IMPLICIT_SYNC_SEED ?? 20261130);
/** IMPLICIT_SYNC_MUTANT=silent-drop drops an append with no gap after it, so a run shows the check sees a missed change. */
const MUTANT = process.env.IMPLICIT_SYNC_MUTANT;
const LOG = process.env.IMPLICIT_SYNC_LOG === "1";
/** Also replace an append with a gap, as docstore does for a `clear()` or a kv gap. IMPLICIT_SYNC_DROPS=0 turns it off. */
const DROPS = process.env.IMPLICIT_SYNC_DROPS !== "0";
const IDS = ["a", "b", "c", "d", "e", "f"];
const NS = [null, 0, 1, 2, 3];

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
const random = rng(SEED);
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;

const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).filter(([k]) => !k.startsWith("$")).sort(([a], [b]) => (a < b ? -1 : 1))) : x));

// Find the on-demand run's `synced` map and its map of live demands, as the running code holds them.
const realSet = Map.prototype.set;
const asked = new WeakSet<object>();
let demands: Map<LoadSubsetOptions, Demand> | undefined;
const demandOf = (o: LoadSubsetOptions) => demands?.get(o);
/** Loaded demands seen with no boundary, by the snapshot they loaded at: one seen later with a boundary at that snapshot took it from `bound()`. */
const shortAt = new WeakMap<Demand, number>();
let synced: Map<string, Row> | undefined;
const isRow = (v: unknown): v is Row => typeof v === "object" && v !== null && Object.keys(v).join() === "seq,doc";
const isDemand = (v: unknown): v is Demand => typeof v === "object" && v !== null && "options" in v && "match" in v && "state" in v;
Map.prototype.set = function (this: Map<unknown, unknown>, k: unknown, v: unknown) {
  if (typeof k === "object" && k !== null && asked.has(k) && isDemand(v)) demands = this as Map<LoadSubsetOptions, Demand>;
  else if (synced === undefined && typeof k === "string" && isRow(v)) synced = this as Map<string, Row>;
  return realSet.call(this, k, v);
} as typeof Map.prototype.set;

const kv = await openHarnessDb({ name: `implicitsync${process.pid}`, forceMemory: true, maxWalBytes: 1 << 30 });
const raw = (await openDocStore({ db: kv, ...schema })).collection("docs");

const history = new Map<string, { seq: number; doc: JsonDoc | undefined }[]>();
let latest = 0;
let listener: ((e: CollectionChange<JsonDoc>) => void) | undefined;
const queue: CollectionChange<JsonDoc>[] = [];
raw.changes((e) => {
  if (e.kind === "append") {
    latest = Math.max(latest, e.seq);
    for (const c of e.changes) {
      const h = history.get(c.id) ?? [];
      h.push({ seq: e.seq, doc: c.deleted ? undefined : JSON.parse(JSON.stringify(c.doc)) });
      history.set(c.id, h);
    }
  }
  if (listener) queue.push(e);
});
const valueAt = (id: string, s: number): JsonDoc | undefined => history.get(id)?.findLast((h) => h.seq <= s)?.doc;
const stateAt = (s: number): Map<string, JsonDoc> => {
  const out = new Map<string, JsonDoc>();
  for (const id of IDS) {
    const doc = valueAt(id, s);
    if (doc) out.set(id, doc);
  }
  return out;
};

const gates: (() => void)[] = [];
/** The newest snapshot whose reads were let run: past the last delivered seq, the run may know a newer value than D4 can. */
let horizon = 0;
const docs = new Proxy(raw, {
  get(target, prop) {
    if (prop === "view") {
      return <R>(body: (snap: unknown) => Promise<R>) =>
        target.view(async (snap) => {
          const at = (snap as { seq: number }).seq;
          if (LOG) trace.push(`  view at ${at}`);
          await new Promise<void>((resolve) =>
            gates.push(() => {
              horizon = Math.max(horizon, at);
              resolve();
            }),
          );
          if (LOG) trace.push(`  view at ${at} reads`);
          return body(snap);
        });
    }
    if (prop === "changes") {
      return (l: (e: CollectionChange<JsonDoc>) => void) => {
        listener = l;
        return () => {
          if (listener === l) listener = undefined;
        };
      };
    }
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});

const ref = (path: string) => new IR.PropRef([path]);
const val = (v: unknown) => new IR.Value(v);
const fn = (name: string, ...args: IR.BasicExpression[]) => new IR.Func(name, args);
const predicate = (where: IR.BasicExpression<boolean> | undefined) => {
  const e = compileSingleRowExpression(where ?? val(true));
  return (doc: JsonDoc) => toBooleanPredicate(e(doc));
};

function whereArb(): IR.BasicExpression<boolean> | undefined {
  switch (Math.floor(random() * 7)) {
    case 0:
    case 1:
      return undefined;
    case 2:
      return fn("eq", ref("g"), val(random() < 0.5)) as IR.BasicExpression<boolean>;
    case 3:
      return fn(pick(["gt", "gte", "lt"]), ref("n"), val(pick([0, 1, 2]))) as IR.BasicExpression<boolean>;
    case 4:
      return fn("in", ref("id"), val(IDS.filter(() => random() < 0.4))) as IR.BasicExpression<boolean>;
    case 5:
      return fn("eq", ref("n"), val(pick([0, 1, 2]))) as IR.BasicExpression<boolean>;
    default:
      return fn("and", fn("eq", ref("g"), val(random() < 0.5)), fn("gte", ref("n"), val(pick([0, 1])))) as IR.BasicExpression<boolean>;
  }
}

/** TanStack's `followsBoundary` and `buildCursorCurrent` (utils/cursor.js), for one leading order value. */
function cursorOf(direction: "asc" | "desc", nulls: "first" | "last", value: number | null) {
  const e = ref("n");
  const nullish = fn("or", fn("isNull", e), fn("isUndefined", e));
  const whereFrom =
    value === null
      ? nulls === "first"
        ? fn("not", nullish)
        : val(false)
      : nulls === "last"
        ? fn("or", fn(direction === "asc" ? "gt" : "lt", e, val(value)), nullish)
        : fn(direction === "asc" ? "gt" : "lt", e, val(value));
  const whereCurrent = value === null ? nullish : fn("eq", e, val(value));
  return { whereFrom, whereCurrent } as LoadSubsetOptions["cursor"];
}

function optionsArb(): LoadSubsetOptions {
  const where = whereArb();
  if (random() < 0.3) return { where } as LoadSubsetOptions;
  const direction = pick(["asc", "desc"] as const);
  const nulls = pick(["first", "last"] as const);
  const o = {
    where,
    orderBy: [{ expression: ref("n"), compareOptions: { direction, nulls, stringSort: "lexical" } }],
    limit: pick([1, 2, 3, 3, Infinity]),
  } as LoadSubsetOptions & { offset?: number };
  if (random() < 0.2) o.offset = 1;
  else if (random() < 0.25) o.cursor = cursorOf(direction, nulls, pick(NS));
  return o;
}

function docArb(id: string): Doc {
  return { id, g: random() < 0.5, n: pick(NS) };
}

/** TanStack's synced rows, and a real TanStack collection fed the same calls. */
function model(mode: "eager" | "on-demand", trial: number, dropped: () => boolean) {
  const rows = new Map<string, JsonDoc>();
  let txn: { staged: Map<string, JsonDoc>; mirrored: boolean } | undefined;
  const faults: string[] = [];
  let mirror: any;
  let ready = false;
  let failed: unknown;
  let invalidations = 0;
  const real = createCollection<JsonDoc, string>({
    id: `mirror${mode}${trial}`,
    getKey: (d) => d.id,
    syncMode: mode,
    startSync: true,
    sync: {
      rowUpdateMode: "full",
      sync: (p: any) => {
        mirror = p;
        p.markReady();
        return mode === "on-demand" ? { loadSubset: () => true } : () => {};
      },
    },
  } as any);
  const params = {
    collection: {},
    begin(o?: { snapshot?: boolean }) {
      if (txn) faults.push("begin while a sync transaction is open");
      if (LOG) trace.push(`  begin`);
      txn = { staged: o?.snapshot ? new Map() : new Map(rows), mirrored: true };
      mirror.begin(o);
    },
    write(m: Message) {
      if (!txn) return void faults.push("write outside a sync transaction");
      if (LOG) trace.push(`  write ${m.type} ${m.type === "delete" ? m.key : canon(m.value)}`);
      if (m.type === "delete") {
        if (!txn.staged.has(m.key) && (mode === "on-demand" || !dropped())) faults.push(`D6 violated: delete of ${m.key}, which TanStack does not hold`);
        txn.staged.delete(m.key);
      } else txn.staged.set(m.value.id, m.value);
      mirror.write(m);
    },
    commit() {
      if (!txn) throw new Error("commit outside a sync transaction");
      rows.clear();
      for (const [k, v] of txn.staged) rows.set(k, v);
      txn = undefined;
      return mirror.commit();
    },
    markReady() {
      ready = true;
    },
    fail(err: unknown) {
      failed = err;
    },
    truncate() {
      faults.push("truncate");
    },
    invalidateLoadedSubsets() {
      invalidations++;
    },
  };
  return {
    rows,
    params,
    faults,
    real,
    get ready() {
      return ready;
    },
    get failed() {
      return failed;
    },
    get invalidations() {
      return invalidations;
    },
    get open() {
      return txn !== undefined;
    },
  };
}

const stats = { trials: { eager: 0, "on-demand": 0 }, steps: 0, loads: 0, reloads: 0, unloads: 0, gaps: 0, drops: 0, withBoundary: 0, boundedByWrites: 0, maxHeld: 0, resolvedLoads: 0, checks: 0, invalidations: 0 };
let trace: string[] = [];

function fail(message: string, detail: Record<string, unknown> = {}): never {
  console.error(`sync bookkeeping violated: ${message}`);
  console.error(JSON.stringify({ seed: SEED, ...detail, trace: trace.slice(-Number(process.env.IMPLICIT_SYNC_TRACE ?? 60)) }, null, 2));
  process.exit(1);
}

const settle = async (rounds: number) => {
  for (let i = 0; i < rounds; i++) await new Promise((r) => setImmediate(r));
};

async function writeSome(): Promise<void> {
  const ids = IDS.filter(() => random() < 0.3);
  if (ids.length === 0) ids.push(pick(IDS));
  if (random() < 0.3) {
    trace.push(`delete ${ids}`);
    await raw.deleteMany(ids);
  } else {
    const ds = ids.map(docArb);
    trace.push(`put ${canon(ds)}`);
    await raw.putMany(ds);
  }
}

async function trial(t: number, mode: "eager" | "on-demand"): Promise<void> {
  stats.trials[mode]++;
  trace = [`trial ${t} ${mode}`];
  await raw.deleteMany(IDS);
  const initial = IDS.filter(() => random() < 0.6).map(docArb);
  if (initial.length) await raw.putMany(initial);
  trace.push(`initial ${canon(initial)}`);
  queue.length = 0;
  gates.length = 0;
  synced = undefined;
  demands = undefined;
  let delivered = latest;
  let dropped = false;
  const m = model(mode, t, () => dropped);
  const options = docstoreCollectionOptions({ collection: docs as typeof raw, syncMode: mode });
  const started = (options.sync.sync as any)(m.params);
  const handle = typeof started === "function" ? { cleanup: started } : started;
  const live = new Set<LoadSubsetOptions>();
  const pending = new Set<Promise<unknown>>();
  const rejected: unknown[] = [];

  const loadOf = (o: LoadSubsetOptions) => {
    asked.add(o);
    stats.loads++;
    const p = handle.loadSubset(o) as Promise<void>;
    const d = demandOf(o);
    live.add(o);
    const tracked = p.then(
      () => {
        stats.resolvedLoads++;
        if (d && demandOf(o) === d && d.state.kind === "loading") fail("D5 violated: a load resolved while its demand is still loading", { options: show(o) });
      },
      (err: unknown) => rejected.push(err),
    );
    pending.add(tracked);
    void tracked.finally(() => pending.delete(tracked));
  };

  const checkDemand = (final: boolean) => {
    const s = synced ?? new Map<string, Row>();
    stats.maxHeld = Math.max(stats.maxHeld, s.size);
    if (canon([...s].map(([k, r]) => [k, r.doc]).sort()) !== canon([...m.rows].sort())) {
      fail("D1 violated: synced and TanStack's rows differ", { synced: [...s.keys()], tanstack: [...m.rows.keys()] });
    }
    for (const [id, row] of s) {
      if (canon(valueAt(id, row.seq)) !== canon(row.doc)) fail("D2 violated: a held row is not its document's value at the row's seq", { id, row, stored: valueAt(id, row.seq) });
      if ((final || !dropped) && row.seq <= delivered && canon(valueAt(id, delivered)) !== canon(row.doc)) {
        fail("D3 violated: a held row missed a delivered change", { id, row, delivered, now: valueAt(id, delivered) });
      }
    }
    if (!final && (dropped || horizon > delivered)) return;
    const at = final ? latest : delivered;
    const now = stateAt(at);
    for (const o of live) {
      const d = demandOf(o);
      if (!d) fail("D4 violated: a live request lost its demand", { options: show(o) });
      if (d.state.kind !== "loaded" || d.state.at > at) continue;
      const boundary = d.state.boundary;
      const before = shortAt.get(d);
      if (!boundary) shortAt.set(d, d.state.at);
      else if (before === d.state.at) {
        stats.boundedByWrites++;
        shortAt.delete(d);
      }
      const cmp = o.orderBy ? makeComparator(o.orderBy[0]!.compareOptions as any) : undefined;
      loadReads(o).forEach((r, i) => {
        const keep = predicate(r.where);
        const plan = planRead(r, raw.indexes);
        const limited = plan.kind === "ranges" && plan.first !== undefined;
        for (const [id, doc] of now) {
          if (!keep(doc)) continue;
          if (limited && i === 0 && boundary && cmp!((doc as Doc).n, boundary.value) >= 0) continue;
          stats.checks++;
          if (!s.has(id)) fail("D4 violated: a loaded demand misses a row it owes", { options: show(o), read: i, id, doc, boundary: boundary?.value, at: d.state.kind === "loaded" ? d.state.at : undefined, held: [...s.keys()] });
        }
      });
    }
  };

  const checkEager = (final: boolean) => {
    const rows = canon([...m.rows].sort());
    if (final) {
      if (!m.ready) fail("E2 violated: the eager run never became ready");
      if (rows !== canon([...stateAt(latest)].sort())) fail("E2 violated: TanStack's rows differ from the store once settled", { rows: [...m.rows.values()], store: [...stateAt(latest).values()] });
      return;
    }
    if (dropped) return;
    if (m.rows.size === 0 && !m.ready) return;
    const seqs = new Set<number>([0]);
    for (const h of history.values()) for (const e of h) seqs.add(e.seq);
    if (![...seqs].some((s) => canon([...stateAt(s)].sort()) === rows)) fail("E1 violated: TanStack's rows are no state the store ever held", { rows: [...m.rows.values()] });
  };

  const check = (final: boolean) => {
    if (m.faults.length > 0) fail(m.faults[0]!);
    if (m.open) fail("a sync transaction was left open between steps");
    if (canon([...m.rows].sort()) !== canon([...(m.real.state as Map<string, JsonDoc>)].sort())) {
      fail("the model and the real TanStack collection hold different rows", { model: [...m.rows.values()], real: [...m.real.state.values()] });
    }
    if (m.failed) fail(`the run failed: ${String(m.failed)}`);
    if (mode === "on-demand") checkDemand(final);
    else checkEager(final);
  };

  for (let step = 0; step < STEPS; step++) {
    stats.steps++;
    const r = random();
    if (r < 0.22) await writeSome();
    else if (r < 0.42) {
      const e = queue.shift();
      if (e) {
        trace.push(`deliver ${e.kind}${e.kind === "append" ? ` ${e.seq}` : ""}`);
        if (e.kind === "append") delivered = Math.max(delivered, e.seq);
        listener?.(e);
      }
    } else if (r < 0.58) {
      if (gates.length) {
        trace.push("release a view");
        gates.splice(Math.floor(random() * gates.length), 1)[0]!();
      }
    } else if (r < 0.72 && mode === "on-demand") {
      const again = live.size > 0 && random() < 0.3;
      const o = again ? pick([...live]) : optionsArb();
      if (again) stats.reloads++;
      trace.push(`load ${again ? "again " : ""}${show(o)}`);
      loadOf(o);
    } else if (r < 0.8 && mode === "on-demand") {
      if (live.size) {
        const o = pick([...live]);
        live.delete(o);
        stats.unloads++;
        trace.push(`unload ${show(o)}`);
        handle.unloadSubset(o);
      }
    } else if (r < 0.86) {
      stats.gaps++;
      trace.push("gap");
      queue.push({ kind: "gap" });
    } else if (r < 0.89) {
      const at = queue.findIndex((e) => e.kind === "append");
      if (at >= 0 && (DROPS || MUTANT === "silent-drop")) {
        stats.drops++;
        trace.push(`drop ${(queue[at] as { seq: number }).seq}${MUTANT === "silent-drop" ? "" : " for a gap"}`);
        if (MUTANT === "silent-drop") queue.splice(at, 1);
        else {
          dropped = true;
          queue.splice(at, 1, { kind: "gap" });
        }
      }
    } else {
      trace.push("tick");
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await settle(Math.floor(random() * 3));
    check(false);
  }

  for (let round = 0; round < 200; round++) {
    while (queue.length) {
      const e = queue.shift()!;
      if (e.kind === "append") delivered = Math.max(delivered, e.seq);
      listener?.(e);
    }
    while (gates.length) gates.shift()!();
    await settle(3);
    await new Promise((resolve) => setTimeout(resolve, 0));
    if (!queue.length && !gates.length && !pending.size) break;
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (pending.size || gates.length || queue.length) fail("D8 violated: the run did not settle", { pending: pending.size, gates: gates.length, queue: queue.length });
  if (rejected.length) fail(`D8 violated: a load rejected: ${String(rejected[0])}`);
  check(true);
  stats.invalidations += m.invalidations;

  if (mode === "on-demand") {
    const s = synced ?? new Map<string, Row>();
    for (const [id, row] of s) {
      const kept = [...live].some((o) => {
        const d = demandOf(o);
        if (!d || d.state.kind !== "loaded" || !predicate(o.where)(row.doc)) return false;
        const b = d.state.boundary;
        return !b || makeComparator(o.orderBy![0]!.compareOptions as any)((row.doc as Doc).n, b.value) <= 0;
      });
      if (!kept) fail("D7 violated: a held row no live demand keeps stayed in memory", { id, doc: row.doc, live: [...live].map(show) });
    }
    for (const o of live) {
      const d = demandOf(o);
      if (d?.state.kind === "loaded" && d.state.boundary) stats.withBoundary++;
    }
  }
  handle.cleanup();
  await m.real.cleanup();
}

function show(o: LoadSubsetOptions): string {
  const e = (x: IR.BasicExpression | undefined): string =>
    !x ? "-" : x.type === "ref" ? x.path.join(".") : x.type === "val" ? JSON.stringify(x.value) : `${x.name}(${x.args.map(e).join(",")})`;
  const ob = o.orderBy?.[0];
  return `where ${e(o.where)}${ob ? ` order ${ob.compareOptions.direction}/${ob.compareOptions.nulls}` : ""}${o.limit !== undefined ? ` limit ${o.limit}` : ""}${(o as { offset?: number }).offset ? ` offset 1` : ""}${o.cursor ? ` cursor ${e(o.cursor.whereCurrent)}` : ""}`;
}

for (let t = 0; t < TRIALS; t++) await trial(t, t % 4 === 3 ? "eager" : "on-demand");
await kv.close();
Map.prototype.set = realSet;
console.log(`D1-D8, E1-E2 sync bookkeeping: HOLDS over ${TRIALS} trials of ${STEPS} steps, seed ${SEED}`, stats);
