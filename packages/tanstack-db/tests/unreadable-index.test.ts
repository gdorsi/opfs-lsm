import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { collection, defineSchema, openDocStore, type Collection, type CollectionChange } from "@opfs-lsm/docstore";
import type { Db } from "@opfs-lsm/kv";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { createCollection, createLiveQueryCollection, eq, type Collection as Tasks } from "@tanstack/db";
import { docstoreCollectionOptions } from "../src/index.ts";

type Todo = { id: string; title: string; done: boolean };

const v1 = defineSchema({ version: 1, collections: { todos: collection<Todo>() } });
// v2 adds a unique index the stored data breaks: its backfill fails.
const v2 = defineSchema({ version: 2, collections: { todos: collection<Todo>().unique("byTitle", "title") } });
// byTitle reads fewer fields than byTitleDone, so a load prefers it while it is ready.
const both = collection<Todo>().unique("byTitle", "title").index("byTitleDone", ["title", "done"]);

const MILK: Todo[] = [
  { id: "a", title: "milk", done: false },
  { id: "b", title: "milk", done: true },
  { id: "c", title: "eggs", done: false },
];

type Item = { id: string; n: number };

const ITEMS: Item[] = Array.from({ length: 200 }, (_, i) => ({ id: `i${i}`, n: i }));
// An object `n` fails byN's backfill.
const UNORDERED: Item = { id: "bad", n: { not: "scalar" } as never };
const unindexed = defineSchema({ version: 1, collections: { items: collection<Item>() } });
const items = (version: number) => defineSchema({ version, collections: { items: collection<Item>().index("byN", "n") } });

const openKv = (name: string) => openHarnessDb({ name, forceMemory: true, maxWalBytes: 1 << 30 });

/**
 * `todos`, recording the index each of its snapshots' queries names: undefined reads every document.
 * While muted, its change feed drops appends; `gap` unmutes it and sends a gap.
 */
function recorded(todos: Collection<Todo, unknown>) {
  const read: (string | undefined)[] = [];
  const listeners = new Set<(event: CollectionChange<Todo>) => void>();
  let muted = false;
  const docs = new Proxy(todos, {
    get(target, prop) {
      if (prop === "changes") {
        return (listener: (event: CollectionChange<Todo>) => void) => {
          listeners.add(listener);
          return target.changes((event) => {
            if (!muted || event.kind !== "append") listener(event);
          });
        };
      }
      if (prop === "view") {
        return (body: (snap: unknown) => Promise<unknown>) =>
          target.view((snap) =>
            body(
              new Proxy(snap, {
                get(s, p) {
                  if (p !== "query") return Reflect.get(s, p, s);
                  return (q: { index?: string }) => (read.push(q.index), s.query(q as never));
                },
              }),
            ),
          );
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    docs,
    read,
    mute: () => {
      muted = true;
    },
    gap: () => {
      muted = false;
      for (const listener of listeners) listener({ kind: "gap" });
    },
  };
}

/** `kv` whose reads of a range wait until `release`: a backfill through it stops before its first chunk. */
function gated(kv: Db) {
  const reached = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  const db = new Proxy(kv, {
    get(target, prop) {
      if (prop === "range") {
        return async function* (range?: Parameters<Db["range"]>[0]) {
          reached.resolve();
          await released.promise;
          yield* target.range(range);
        };
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db, reached: reached.promise, release: () => released.resolve() };
}

/** The ids a live query of `title` over `tasks` shows. */
async function titled(tasks: Tasks<Todo, string, any>, title: string) {
  const q = createLiveQueryCollection((q) => q.from({ t: tasks }).where(({ t }) => eq(t.title, title)));
  await q.preload();
  const ids = q.toArray.map((r) => r.id).sort();
  await q.cleanup();
  return ids;
}

async function shown(coll: Collection<Todo, unknown>, title: string, syncMode: "eager" | "on-demand" = "on-demand") {
  const tasks = createCollection(docstoreCollectionOptions({ collection: coll, syncMode }));
  const ids = await titled(tasks, title);
  await tasks.cleanup();
  return ids;
}

for (const syncMode of ["eager", "on-demand"] as const) {
  test(`${syncMode}: a query on a field whose index failed its backfill still shows its rows`, async () => {
    const kv = await openKv(`db${randomUUID().slice(0, 8)}`);
    try {
      await (await openDocStore({ db: kv, ...v1 })).collection("todos").putMany(MILK);
      const todos = (await openDocStore({ db: kv, ...v2 })).collection("todos");
      await assert.rejects(todos.query({ index: "byTitle" }), { code: "index-failed" });
      assert.deepEqual(await shown(todos, "milk", syncMode), ["a", "b"]);
    } finally {
      await kv.close();
    }
  });
}

test("on-demand: a load whose best index failed its backfill reads another index, not every document", async () => {
  const kv = await openKv(`db${randomUUID().slice(0, 8)}`);
  try {
    await (await openDocStore({ db: kv, ...v1 })).collection("todos").putMany(MILK);
    const todos = (await openDocStore({ db: kv, ...defineSchema({ version: 2, collections: { todos: both } }) })).collection("todos");
    await assert.rejects(todos.query({ index: "byTitle" }), { code: "index-failed" });
    const { docs, read } = recorded(todos);
    assert.deepEqual(await shown(docs, "milk"), ["a", "b"]);
    assert.deepEqual(read, ["byTitleDone"]);
  } finally {
    await kv.close();
  }
});

test("on-demand: while another tab builds an index, loads read another index, and the built index once it is ready", async () => {
  const name = `db${randomUUID().slice(0, 8)}`;
  const kv = await openKv(name);
  const other = gated(await openKv(name));
  try {
    await (await openDocStore({ db: kv, ...v1 })).collection("todos").putMany(MILK);
    const todos = (await openDocStore({ db: kv, ...defineSchema({ version: 2, collections: { todos: both } }) })).collection("todos");
    await todos.put({ id: "b", title: "bread", done: true });
    // A newer schema declares byTitle as stored, so it rebuilds the failed index.
    const opening = openDocStore({ db: other.db, ...defineSchema({ version: 3, collections: { todos: both } }) });
    await other.reached;
    await kv.sync();
    await assert.rejects(todos.query({ index: "byTitle" }), { code: "schema" });

    const { docs, read } = recorded(todos);
    const tasks = createCollection(docstoreCollectionOptions({ collection: docs, syncMode: "on-demand" }));
    assert.deepEqual(await titled(tasks, "milk"), ["a"]);
    assert.deepEqual(read, ["byTitleDone"]);

    other.release();
    await opening;
    await kv.sync();
    assert.deepEqual(await titled(tasks, "eggs"), ["c"]);
    assert.deepEqual(read, ["byTitleDone", "byTitle"]);
    await tasks.cleanup();
  } finally {
    other.release();
    await other.db.close();
    await kv.close();
  }
});

/** Polls `done`: a subscription to an on-demand collection would load every row. */
async function polled(done: () => boolean, what: string) {
  for (let i = 0; i < 250 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(done(), `timed out waiting for ${what}`);
}

/** Shows the 3 items with the lowest `n` from `coll`, puts one more, and waits for the TanStack collection to hold only those 3. */
async function holdsOnlyTheWindow(coll: Collection<Item, unknown>) {
  const tasks = createCollection(docstoreCollectionOptions({ collection: coll, syncMode: "on-demand" }));
  const top = createLiveQueryCollection((q) => q.from({ i: tasks }).orderBy(({ i }) => i.n).limit(3));
  await top.preload();
  assert.deepEqual(top.toArray.map((r) => r.id), ["i0", "i1", "i2"]);
  await coll.put({ id: "late", n: 1000 });
  await polled(() => tasks.size === 3, "the window to drop the rows past it");
  assert.deepEqual([...tasks.keys()].sort(), ["i0", "i1", "i2"]);
  await top.cleanup();
  await tasks.cleanup();
}

test("on-demand: a window whose order index failed its backfill holds only its rows", async () => {
  const kv = await openKv(`db${randomUUID().slice(0, 8)}`);
  try {
    await (await openDocStore({ db: kv, ...unindexed })).collection("items").putMany([...ITEMS, UNORDERED]);
    const coll = (await openDocStore({ db: kv, ...items(2) })).collection("items");
    await assert.rejects(coll.query({ index: "byN" }), { code: "index-failed" });
    await holdsOnlyTheWindow(coll);
  } finally {
    await kv.close();
  }
});

test("on-demand: a window whose order index another tab builds holds only its rows", async () => {
  const name = `db${randomUUID().slice(0, 8)}`;
  const kv = await openKv(name);
  const other = gated(await openKv(name));
  try {
    await (await openDocStore({ db: kv, ...unindexed })).collection("items").putMany([...ITEMS, UNORDERED]);
    const coll = (await openDocStore({ db: kv, ...items(2) })).collection("items");
    await coll.delete("bad");
    // A newer schema declares byN as stored, so it rebuilds the failed index.
    const opening = openDocStore({ db: other.db, ...items(3) });
    await other.reached;
    await kv.sync();
    await assert.rejects(coll.query({ index: "byN" }), { code: "schema" });
    await holdsOnlyTheWindow(coll);
    other.release();
    await opening;
  } finally {
    other.release();
    await other.db.close();
    await kv.close();
  }
});

test("on-demand: after another tab redefines a demand's index, a gap rereads the demand through an index it can read", async () => {
  const name = `db${randomUUID().slice(0, 8)}`;
  const kv = await openKv(name);
  const other = await openKv(name);
  try {
    const todos = (await openDocStore({ db: kv, ...defineSchema({ version: 1, collections: { todos: both } }) })).collection("todos");
    await todos.putMany([MILK[0]!, MILK[2]!]);
    const { docs, read, mute, gap } = recorded(todos);
    const tasks = createCollection(docstoreCollectionOptions({ collection: docs, syncMode: "on-demand" }));
    const milk = createLiveQueryCollection((q) => q.from({ t: tasks }).where(({ t }) => eq(t.title, "milk")));
    await milk.preload();
    assert.deepEqual(read, ["byTitle"]);

    const redefined = collection<Todo>().index("byTitle", "done").index("byTitleDone", ["title", "done"]);
    const newer = (await openDocStore({ db: other, ...defineSchema({ version: 2, collections: { todos: redefined } }) })).collection("todos");
    mute();
    await newer.put({ id: "d", title: "milk", done: true });
    await kv.sync();
    await assert.rejects(todos.query({ index: "byTitle" }), { code: "schema" });
    assert.deepEqual(milk.toArray.map((r) => r.id), ["a"]);

    gap();
    await polled(() => milk.size === 2, "the reread after the gap");
    assert.deepEqual(milk.toArray.map((r) => r.id).sort(), ["a", "d"]);
    assert.deepEqual(read.slice(1), ["byTitleDone"]);
    assert.equal(tasks.status, "ready");
    await milk.cleanup();
    await tasks.cleanup();
  } finally {
    await other.close();
    await kv.close();
  }
});
