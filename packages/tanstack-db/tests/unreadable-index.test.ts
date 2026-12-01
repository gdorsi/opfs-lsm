import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { collection, defineSchema, openDocStore, type Collection } from "@opfs-lsm/docstore";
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

const openKv = (name: string) => openHarnessDb({ name, forceMemory: true, maxWalBytes: 1 << 30 });

/** `todos`, recording the index each of its snapshots' queries names: undefined reads every document. */
function recorded(todos: Collection<Todo, unknown>) {
  const read: (string | undefined)[] = [];
  const docs = new Proxy(todos, {
    get(target, prop) {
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
  return { docs, read };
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
