/**
 * An on-demand load that was reading when a gap arrived replays its buffered
 * changes once it lands, after the gap's reread has taken its list of held
 * rows. A buffered put of a row that was not held then, and that the change
 * behind the gap deleted, puts the row back, and nothing reads it again.
 *
 * Public calls only, on one tab: two live queries, a put and `clear()`. The
 * views are held open the way collection.test.ts's `gatedView` holds them, to
 * stand in for reads that are still running when the other calls land:
 *
 * 1. `where g = false` loads (view F1 held). A put of e with g = true arrives
 *    while F1 reads: no demand keeps e, so it is not held; F1 buffers it.
 * 2. `where g = true` loads (view F2 held).
 * 3. `docs.clear()` deletes e. docstore sends a gap, whose reread takes both
 *    demands and the held rows: none.
 * 4. The views land. F1 replays its buffer: the `g = true` demand is loading
 *    (the reread took it), so it keeps e, and F1 commits e. The reread found
 *    no e and has no e in its list, so it removes nothing.
 *
 * The `g = true` live query then shows e, which no longer exists, until the
 * next gap or a write to e. Exits 1 while that happens, 0 once fixed.
 */
import "fake-indexeddb/auto";
import { collection, defineSchema, openDocStore, type CollectionSnapshot } from "@opfs-lsm/docstore";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { createCollection, createLiveQueryCollection, eq } from "@tanstack/db";
import { docstoreCollectionOptions } from "../../src/index.ts";

type Doc = { id: string; g: boolean };
const schema = defineSchema({ version: 1, collections: { docs: collection<Doc>() } });

const kv = await openHarnessDb({ name: `cexstalegap${process.pid}`, forceMemory: true, maxWalBytes: 1 << 30 });
const raw = (await openDocStore({ db: kv, ...schema })).collection("docs");

const held: (() => void)[] = [];
const docs = new Proxy(raw, {
  get(target, prop) {
    if (prop === "view") {
      return <R>(body: (snap: CollectionSnapshot<Doc, any>) => Promise<R>) =>
        target.view(async (snap) => {
          await new Promise<void>((resolve) => held.push(resolve));
          return body(snap);
        });
    }
    const value = Reflect.get(target, prop, target);
    return typeof value === "function" ? value.bind(target) : value;
  },
});

const settle = async () => {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
};

const tasks = createCollection(docstoreCollectionOptions({ collection: docs, syncMode: "on-demand" }));
const off = createLiveQueryCollection((q) => q.from({ d: tasks }).where(({ d }) => eq(d.g, false)));
void off.preload();
await settle();
if (held.length !== 1) throw new Error(`expected the g = false load to be reading, ${held.length} views held`);

await raw.put({ id: "e", g: true });
const on = createLiveQueryCollection((q) => q.from({ d: tasks }).where(({ d }) => eq(d.g, true)));
void on.preload();
await settle();
if (held.length !== 2) throw new Error(`expected the g = true load to be reading, ${held.length} views held`);

await raw.clear();
await settle();
while (held.length) {
  held.shift()!();
  await settle();
}
await settle();

const stored = await raw.get("e");
const shown = on.toArray.map((d) => d.id);
await on.cleanup();
await off.cleanup();
await tasks.cleanup();
await kv.close();

if (stored === undefined && shown.includes("e")) {
  console.log(`COUNTEREXAMPLE: after docs.clear() the "g = true" live query shows ${JSON.stringify(shown)}, and docs.get("e") is undefined`);
  process.exit(1);
}
console.log(`fixed: the live query shows ${JSON.stringify(shown)}, the store holds e: ${stored !== undefined}`);
