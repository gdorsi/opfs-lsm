/**
 * IMP-TABS: two tabs, two kv handles on one database. Tab B writes through a
 * handle whose catalog can lag tab A's (a clear, an upgrade, a flush that
 * reaches B's feed as a gap), and may hold an older schema. B may get no
 * BroadcastChannel message, and then learns of A's writes only at `sync()`.
 * The store keeps `bound` (the catalog it reads with) and `syncedAt` (the kv
 * seq whose catalog `bound` is) in step, and retries a write whose catalog
 * moved (src/store.ts, `follow`, `collectionAt`, `readCatalog`, `write`).
 * What that must give:
 * - every write lands under the stored catalog, from either tab: after a sync,
 *   the kv keys, the reads of both tabs and A's change feed match the model;
 * - "a v1 handle keeps byCreated up to date too" (README, Schema versions),
 *   and a query on an index the stored catalog lacks throws "schema";
 * - a read without a sync sees one state of the history: rows and getMany
 *   equal the model after some command, no older than what this tab saw
 *   or wrote, and no older than the last state whose seq the snapshot passed;
 *   and each index read of the same snapshot equals the model of that index
 *   (entries, or the error code) after some command no older than that.
 *   Index reads are matched one by one: an upgrade writes several records,
 *   and a lagging tab can stop between them.
 *
 *   ../kv/node_modules/.bin/tsx --conditions=opfs-lsm-source formal/implicit/model-tabs.ts [RUNS] [SEED]
 */
import fc from "fast-check";
import type { Db } from "@opfs-lsm/kv";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { openDocStore, type DocStore } from "../../src/index.js";
import { whenIdle } from "../../src/internal.js";
import { entryOf, results, type Doc } from "./lib/oracle.js";
import { IDS, cmd as anyCmd } from "./lib/random.js";
import { ALL, INDEXES, schemaAt } from "./lib/schema.js";
import { Violation, World, type Cmd, type Labeled } from "./lib/world.js";

const RUNS = Number(process.argv[2] ?? 150);
const SEED = Number(process.argv[3] ?? 20261129);

type Tab = { kv: Db; store: DocStore<any>; version: number; names: readonly string[]; seen: number; seq: number };
type Step =
  | { readonly kind: "on"; readonly tab: "A" | "B"; readonly cmd: Labeled }
  | { readonly kind: "peek"; readonly tab: "A" | "B" }
  | { readonly kind: "reopenB"; readonly current: boolean }
  | { readonly kind: "check" };

// No puts during an upgrade: a lagging tab could then stop between two of its records, at a state no command ends in.
const onA = anyCmd.map((c): Labeled => (c.kind === "upgrade" ? { kind: "upgrade", names: c.names, label: `upgrade ${JSON.stringify(c.names)}` } : c));
const onB = anyCmd.filter((c) => c.kind !== "reopen" && c.kind !== "upgrade");
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 4, arbitrary: onA.map((cmd) => ({ kind: "on" as const, tab: "A" as const, cmd })) },
  { weight: 5, arbitrary: onB.map((cmd) => ({ kind: "on" as const, tab: "B" as const, cmd })) },
  { weight: 3, arbitrary: fc.constantFrom("A" as const, "B" as const).map((tab) => ({ kind: "peek" as const, tab })) },
  { weight: 1, arbitrary: fc.boolean().map((current) => ({ kind: "reopenB" as const, current })) },
  { weight: 1, arbitrary: fc.constant({ kind: "check" as const }) },
);
const label = (s: Step) => (s.kind === "on" ? `${s.tab}: ${s.cmd.label}` : s.kind === "peek" ? `peek ${s.tab}` : s.kind === "reopenB" ? `reopen B ${s.current ? "at the current schema" : "at its schema"}` : "sync, check");

const show = (v: unknown) => JSON.stringify(v);
const sorted = (docs: Iterable<Doc>) => show([...docs].sort((x, y) => (x.id < y.id ? -1 : x.id > y.id ? 1 : 0)));

async function openKv(name: string, bus: boolean): Promise<Db> {
  const g = globalThis as { BroadcastChannel?: unknown };
  const real = g.BroadcastChannel;
  if (!bus) g.BroadcastChannel = undefined;
  try {
    return await openHarnessDb({ name, forceMemory: true, maxWalBytes: 1 << 30 });
  } finally {
    g.BroadcastChannel = real;
  }
}

const codeOf = async (p: Promise<unknown>): Promise<unknown> => {
  try {
    return { ok: await p };
  } catch (err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code;
    throw err;
  }
};

/** What a query of every entry of index `n` gives in state `l`. */
function expected(l: World["log"][number], n: string): unknown {
  const state = l.catalog.get(n);
  if (state === undefined) return "schema";
  if (state === "failed") return "index-failed";
  return { ok: results(l.docs.values(), INDEXES[n], {}).map((h) => entryOf(h, INDEXES[n])) };
}

/** Run `body` with tab B's handle in the world's place. */
async function asB<R>(w: World, b: Tab, body: () => Promise<R>): Promise<R> {
  const a = { kv: w.kv, store: w.store, names: w.names };
  w.kv = b.kv;
  w.store = b.store;
  try {
    return await body();
  } finally {
    w.kv = a.kv;
    w.store = a.store;
    w.names = a.names;
  }
}

let states = 0;
let peeks = 0;
let behind = 0;
let ran = 0;
const t0 = performance.now();
await fc.assert(
  fc.asyncProperty(fc.boolean(), fc.array(step, { maxLength: 30, size: "max" }), async (bus, steps) => {
    const w = new World(ALL);
    w.syncMarks = true;
    const done: string[] = [`B ${bus ? "with" : "without"} the bus`];
    let b: Tab | undefined;
    const a = { seen: 0, seq: -1 };
    const openB = async (version: number, names: readonly string[]) => {
      const kv = await openKv(w.dbName, bus);
      const store = await openDocStore({ db: kv, ...schemaAt(version, names) });
      const seq = await store.collection("d").view(async (s) => s.seq);
      b = { kv, store, version, names, seen: 0, seq };
      b.seen = floor(seq, 0);
    };
    const closeB = async () => {
      if (b) await whenIdle(b.store);
      await b?.kv.close();
    };
    /** The oldest state a snapshot at `seq` can be: the last one whose mark it passed, and no older than `seen`. */
    const floor = (seq: number, seen: number) => Math.max(seen, w.log.findLastIndex((l) => l.seq <= seq));
    const peek = async (tab: { seen: number; seq: number }, store: DocStore<any>, name: string, names: readonly string[]) => {
      const got = await store.collection("d").view(async (s) => {
        const indexes: [string, unknown][] = [];
        for (const n of names) indexes.push([n, await codeOf(s.queryEntries({ index: n } as never).then((r) => r.entries))]);
        return { seq: s.seq, docs: (await s.query({})).docs as Doc[], many: await s.getMany(IDS), indexes };
      });
      if (got.seq < tab.seq) throw new Violation(`tab ${name} read seq ${got.seq} after ${tab.seq}`);
      const from = floor(got.seq, tab.seen);
      const j = w.log.findIndex((l, i) => i >= from && sorted(l.docs.values()) === sorted(got.docs) && show(IDS.map((id) => l.docs.get(id))) === show(got.many));
      if (j < 0) {
        throw new Violation(`tab ${name} read a state no command ends in, or one older than it saw\n  got:  ${sorted(got.docs)} at seq ${got.seq}\n  want: one of ${show(w.log.slice(from).map((l) => ({ seq: l.seq, docs: sorted(l.docs.values()) })))}`);
      }
      for (const [n, read] of got.indexes) {
        if (!w.log.some((l, i) => i >= from && show(read) === show(expected(l, n)))) {
          throw new Violation(`tab ${name} read index ${n} as no command left it\n  got:  ${show(read)} at seq ${got.seq}\n  want: one of ${show(w.log.slice(from).map((l) => expected(l, n)))}`);
        }
      }
      if (j < w.log.length - 1) behind++;
      tab.seen = j;
      tab.seq = got.seq;
      peeks++;
    };
    const check = async () => {
      await b!.kv.sync();
      await w.kv.sync();
      await whenIdle(b!.store);
      await w.check(IDS);
      await asB(w, b!, () => w.checkReads(IDS, b!.names));
      a.seen = b!.seen = w.log.length - 1;
      states++;
    };
    try {
      await w.open();
      await openB(w.version, w.names);
      for (const s of steps) {
        done.push(label(s));
        ran++;
        switch (s.kind) {
          case "on": {
            const cmd: Cmd = s.cmd;
            if (s.tab === "A") {
              await w.run(cmd);
              a.seen = w.log.length - 1;
            } else {
              await asB(w, b!, () => w.run(cmd));
              b!.seen = w.log.length - 1;
            }
            break;
          }
          case "peek":
            if (s.tab === "A") await peek(a, w.store, "A", w.names);
            else await peek(b!, b!.store, "B", b!.names);
            break;
          case "reopenB":
            await closeB();
            await openB(s.current ? w.version : b!.version, s.current ? w.names : b!.names);
            break;
          case "check":
            await check();
            break;
        }
      }
      await check();
    } catch (err) {
      throw new Error(`${err instanceof Violation ? err.message : String(err)}\n  history: ${done.join(" ; ")}`);
    } finally {
      await closeB().catch(() => undefined);
      await w.close().catch(() => undefined);
    }
  }),
  { numRuns: RUNS, seed: SEED, includeErrorInReport: true },
).catch((err: unknown) => {
  console.error(String(err));
  process.exit(1);
});
console.log(`IMP-TABS HOLDS: ${RUNS} histories, seed ${SEED}, ${ran} steps, ${states} synced checks, ${peeks} unsynced reads (${behind} behind the latest state), ${((performance.now() - t0) / 1000).toFixed(1)} s`);
