import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { collection, defineSchema, DocStoreError, openDocStore } from "@opfs-lsm/docstore";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { createCollection, createLiveQueryCollection, eq } from "@tanstack/db";
import { docstoreCollectionOptions } from "../src/index.ts";

type Todo = { id: string; title: string; done: boolean };

const v1 = defineSchema({ version: 1, collections: { todos: collection<Todo>() } });
// v2 adds a unique index the stored data breaks: its backfill fails.
const v2 = defineSchema({ version: 2, collections: { todos: collection<Todo>().unique("byTitle", "title") } });

for (const syncMode of ["eager", "on-demand"] as const) {
  test(`${syncMode}: a query on a field whose index failed its backfill still shows its rows`, async () => {
    const kv = await openHarnessDb({ name: `db${randomUUID().slice(0, 8)}`, forceMemory: true, maxWalBytes: 1 << 30 });
    try {
      await (await openDocStore({ db: kv, ...v1 })).collection("todos").putMany([
        { id: "a", title: "milk", done: false },
        { id: "b", title: "milk", done: true },
        { id: "c", title: "eggs", done: false },
      ]);
      const todos = (await openDocStore({ db: kv, ...v2 })).collection("todos");
      await assert.rejects(todos.query({ index: "byTitle" }), { code: "index-failed" });

      const coll = createCollection(docstoreCollectionOptions({ collection: todos, syncMode }));
      const milk = createLiveQueryCollection((q) => q.from({ t: coll }).where(({ t }) => eq(t.title, "milk")));
      await milk.preload();
      assert.deepEqual(milk.toArray.map((r) => r.id).sort(), ["a", "b"]);
      await milk.cleanup();
      await coll.cleanup();
    } finally {
      await kv.close();
    }
  });
}

test("on-demand: a query routed through an index a newer schema still builds shows its rows", async () => {
  const kv = await openHarnessDb({ name: `db${randomUUID().slice(0, 8)}`, forceMemory: true, maxWalBytes: 1 << 30 });
  try {
    const plain = defineSchema({ version: 1, collections: { todos: collection<Todo>().index("byTitle", "title") } });
    const todos = (await openDocStore({ db: kv, ...plain })).collection("todos");
    await todos.putMany([
      { id: "a", title: "milk", done: false },
      { id: "c", title: "eggs", done: false },
    ]);
    const building = new Proxy(todos, {
      get(target, prop) {
        if (prop === "view") {
          return (body: (snap: unknown) => Promise<unknown>) =>
            target.view((snap) =>
              body(
                new Proxy(snap, {
                  get(s, p) {
                    if (p !== "query") return Reflect.get(s, p, s);
                    return (q: { index?: string }) =>
                      q.index === undefined ? s.query(q as never) : Promise.reject(new DocStoreError("schema", "a newer schema is building it"));
                  },
                }),
              ),
            );
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const coll = createCollection(docstoreCollectionOptions({ collection: building, syncMode: "on-demand" }));
    const milk = createLiveQueryCollection((q) => q.from({ t: coll }).where(({ t }) => eq(t.title, "milk")));
    await milk.preload();
    assert.deepEqual(milk.toArray.map((r) => r.id), ["a"]);
    await milk.cleanup();
    await coll.cleanup();
  } finally {
    await kv.close();
  }
});
