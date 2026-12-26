/**
 * Y2. What a doc holds as pending (an update that arrived before one it builds
 * on, or a delete of content it lacks) is stored by the paths that write it:
 * the constructor's full state, destroy's update against the doc's own state
 * vector, and the merge's full state, which replaces the stored updates it
 * read. Each rests on Yjs writing `pendingStructs` and `pendingDs` into
 * `encodeStateAsUpdate`, and on the merge replacing a pending update only
 * with a state that still holds it.
 *
 * Property: a target doc gets a random subset of two clients' updates in a
 * random order, some before the persistence is attached and some after, with
 * merges at `trimSize` 2 running while content is pending. After destroy, a
 * fresh doc loads the stored updates; it must hold what the target held, and
 * once it gets only the updates the target never got, it must equal a doc
 * that got every update. Evidence, not proof: IMPLICIT_YPENDING_RUNS
 * (default 300) runs, seed IMPLICIT_YPENDING_SEED, drawn with mulberry32.
 */
import "fake-indexeddb/auto";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import * as Y from "yjs";
import { KvPersistence } from "../../src/index.ts";

const runs = Number(process.env.IMPLICIT_YPENDING_RUNS ?? 300);
const seed = Number(process.env.IMPLICIT_YPENDING_SEED ?? 20261130);
/** IMPLICIT_YPENDING_MUTANT=1 drops the target's pending content before destroy, the loss of a teardown that skipped it, to show the check sees it. */
const mutant = process.env.IMPLICIT_YPENDING_MUTANT === "1";

function mulberry32(state: number): () => number {
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const rand = mulberry32(seed);
const int = (n: number) => Math.floor(rand() * n);

function fail(message: string, detail: unknown = {}): never {
  console.error(`Y2 violated: ${message}`, JSON.stringify(detail));
  process.exit(1);
}

const view = (d: Y.Doc) => JSON.stringify({ t: d.getText("t").toString(), m: Object.entries(d.getMap("m").toJSON()).sort(([a], [b]) => (a < b ? -1 : 1)) });

/** Two clients' edits as the updates they emit, with syncs between them so updates build on each other. */
function history(): Uint8Array[] {
  const a = new Y.Doc();
  const b = new Y.Doc();
  const updates: Uint8Array[] = [];
  a.on("update", (u: Uint8Array, origin: unknown) => origin !== "sync" && updates.push(u));
  b.on("update", (u: Uint8Array, origin: unknown) => origin !== "sync" && updates.push(u));
  for (let n = 3 + int(8); n > 0; n--) {
    const d = rand() < 0.5 ? a : b;
    const t = d.getText("t");
    const r = int(5);
    if (r === 0 && t.length > 0) t.delete(int(t.length), 1);
    else if (r === 1) d.getMap("m").set(`k${int(3)}`, int(100));
    else if (r === 2) d.getMap("m").delete(`k${int(3)}`);
    else t.insert(int(t.length + 1), String.fromCharCode(97 + int(26)));
    if (rand() < 0.4) {
      Y.applyUpdate(b, Y.encodeStateAsUpdate(a, Y.encodeStateVector(b)), "sync");
      Y.applyUpdate(a, Y.encodeStateAsUpdate(b, Y.encodeStateVector(a)), "sync");
    }
  }
  return updates;
}

const db = await openHarnessDb({ name: `implicitypending${process.pid}`, forceMemory: true, maxWalBytes: 1 << 30 });
let pendingSeen = 0;
let mergedWhilePending = 0;
for (let run = 0; run < runs; run++) {
  const updates = history();
  const order = updates.map((_, i) => i).sort(() => rand() - 0.5);
  const given = order.filter(() => rand() < 0.7);
  const early = int(given.length + 1);
  const target = new Y.Doc();
  for (const i of given.slice(0, early)) Y.applyUpdate(target, updates[i]!);
  const p = new KvPersistence(db, `doc${run}`, target, { trimSize: 2, trimDelayMs: 0 });
  await p.whenSynced;
  for (const i of given.slice(early)) {
    Y.applyUpdate(target, updates[i]!);
    if (rand() < 0.3) {
      const pending = !!(target.store.pendingStructs || target.store.pendingDs);
      await new Promise((r) => setTimeout(r, 1));
      if (pending) mergedWhilePending++;
    }
  }
  if (target.store.pendingStructs || target.store.pendingDs) pendingSeen++;
  const { pendingStructs, pendingDs } = target.store;
  if (mutant) {
    target.store.pendingStructs = null;
    target.store.pendingDs = null;
  }
  await p.destroy();
  Object.assign(target.store, { pendingStructs, pendingDs });

  const loaded = new Y.Doc();
  const q = new KvPersistence(db, `doc${run}`, loaded);
  await q.whenSynced;
  await q.destroy();
  if (view(loaded) !== view(target)) fail("the reloaded doc differs from the target", { run, target: view(target), loaded: view(loaded) });

  const full = new Y.Doc();
  for (const u of updates) Y.applyUpdate(full, u);
  const missing = updates.filter((_, i) => !given.includes(i));
  for (const u of missing) {
    Y.applyUpdate(loaded, u);
    Y.applyUpdate(target, u);
  }
  if (view(target) !== view(full)) fail("Yjs itself did not converge, so the run proves nothing", { run });
  if (view(loaded) !== view(full)) fail("pending content was lost: the reloaded doc plus the missing updates differs from every update", { run, loaded: view(loaded), full: view(full) });
  if (loaded.store.pendingStructs || loaded.store.pendingDs) fail("the reloaded doc still holds pending content once every update arrived", { run });
}
await db.close();
console.log(`Y2 pending content: HOLDS over ${runs} runs, seed ${seed}; ${pendingSeen} ended with content pending at destroy, ${mergedWhilePending} pauses long enough for a due merge came while content was pending`);
