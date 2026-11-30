/**
 * W1: `utils.transact` resolves once the collection shows the write, in both
 * sync modes, even when the write lands while docstore's change feed reads
 * the catalog after a kv gap. `persist` and `transact` rely on docstore
 * delivering a write's change before the write resolves: an on-demand run
 * applies each change as it arrives, and a live eager run too. docstore holds
 * the events that arrive while it reads the catalog, and resolves a write
 * once those reads have landed.
 *
 * kv sends a gap when a tab's memtable jumps past seqs it never announced,
 * after another tab's flush or a repair; the script sends kv's gap event to
 * docstore's listeners itself. The views
 * that start while the gap is handled (the run's reread, then docstore's
 * catalog read) are held open and let go in the order they started, one
 * each round until `transact` resolves, to stand in for a catalog read that
 * is still running when the write lands.
 *
 * Holds when the collection shows v 2 as `transact` resolves. Exits 1 and
 * prints COUNTEREXAMPLE when it still shows v 1.
 */
import "fake-indexeddb/auto";
import { collection, defineSchema, openDocStore } from "@opfs-lsm/docstore";
import type { ChangeEvent, Db } from "@opfs-lsm/kv";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { createCollection, createLiveQueryCollection, eq } from "@tanstack/db";
import { docstoreCollectionOptions } from "../../src/index.ts";

type Doc = { id: string; g: boolean; v: number };
const schema = defineSchema({ version: 1, collections: { docs: collection<Doc>() } });

const kv = await openHarnessDb({ name: `cexwritefeed${process.pid}`, forceMemory: true, maxWalBytes: 1 << 30 });
const listeners = new Set<(event: ChangeEvent) => void>();
let holding = false;
const held: (() => void)[] = [];
const tapped = new Proxy(kv, {
  get(target, prop) {
    if (prop === "changes") {
      return (listener: (event: ChangeEvent) => void) => {
        listeners.add(listener);
        const off = target.changes(listener);
        return () => {
          listeners.delete(listener);
          off();
        };
      };
    }
    if (prop === "view") {
      return (body: (snap: unknown) => unknown) => {
        if (!holding) return target.view(body as never);
        return target.view(async (snap) => {
          await new Promise<void>((resolve) => held.push(resolve));
          return (body as (s: typeof snap) => unknown)(snap);
        });
      };
    }
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
}) as Db;

const raw = (await openDocStore({ db: tapped, ...schema })).collection("docs");
const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

/** The v the collection shows when `transact` resolves, and the v it shows once every held read landed. */
async function attempt(syncMode: "eager" | "on-demand", round: number): Promise<{ onResolve: number | undefined; later: number | undefined }> {
  await raw.put({ id: "x", g: true, v: 1 });
  const tasks = createCollection(docstoreCollectionOptions({ collection: raw, syncMode, id: `tasks-${syncMode}-${round}` }));
  const shown = createLiveQueryCollection((q) => q.from({ d: tasks }).where(({ d }) => eq(d.g, true)));
  await shown.preload();
  await settle();
  if (tasks.get("x")?.v !== 1) throw new Error(`expected ${syncMode} to show x at v 1, it shows ${tasks.get("x")?.v}`);

  const seq = await kv.view((snap) => snap.seq);
  holding = true;
  for (const listener of listeners) listener({ kind: "gap", through: seq + 1 } as ChangeEvent);
  holding = false;

  let onResolve: number | undefined;
  let resolved = false;
  const done = tasks.utils.transact(["x"], () => [{ id: "x", g: true, v: 2 }]).then(() => {
    resolved = true;
    onResolve = tasks.get("x")?.v;
  });
  for (let i = 0; i < 100 && !resolved; i++) {
    await settle();
    if (!resolved) held.shift()?.();
  }
  await done;
  while (held.length) held.shift()!();
  await settle();
  const later = tasks.get("x")?.v;
  await shown.cleanup();
  await tasks.cleanup();
  return { onResolve, later };
}

const results: string[] = [];
for (const [round, mode] of (["on-demand", "eager"] as const).entries()) {
  const { onResolve, later } = await attempt(mode, round);
  if (onResolve !== 2) results.push(`${mode}: transact resolved with x stored at v 2 while the collection showed v ${onResolve}; it shows v ${later} once docstore's catalog read lands`);
}
await kv.close();

if (results.length) {
  console.log(`COUNTEREXAMPLE:\n${results.join("\n")}`);
  process.exit(1);
}
console.log("W1 write shown on resolve: HOLDS, transact resolved once the collection showed the write, on-demand and eager");
