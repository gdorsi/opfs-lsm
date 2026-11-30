import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { collection, defineSchema, openDocStore } from "@opfs-lsm/docstore";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { createCollection, createLiveQueryCollection, localOnlyCollectionOptions, type Collection } from "@tanstack/db";
import { docstoreCollectionOptions } from "../src/index.ts";

type Doc = { id: string; n: number | null };
const schema = defineSchema({ version: 1, collections: { docs: collection<Doc>().index("byN", "n") } });

test("an on-demand window with limit Infinity shows every row, as TanStack does", async () => {
  const kv = await openHarnessDb({ name: `db${randomUUID().slice(0, 8)}`, forceMemory: true, maxWalBytes: 1 << 30 });
  try {
    const docs = (await openDocStore({ db: kv, ...schema })).collection("docs");
    const rows: Doc[] = [
      { id: "a", n: 3 },
      { id: "b", n: 1 },
      { id: "c", n: 2 },
      { id: "d", n: null },
    ];
    await docs.putMany(rows);
    const target = createCollection(docstoreCollectionOptions({ collection: docs, syncMode: "on-demand" }));
    const reference = createCollection(localOnlyCollectionOptions({ getKey: (d: Doc) => d.id, initialData: rows }));
    const all = (c: Collection<Doc, string, any>) =>
      createLiveQueryCollection((q) => q.from({ d: c }).orderBy(({ d }) => d.n, { direction: "asc", nulls: "last" }).limit(Infinity));
    const got = all(target);
    const want = all(reference);
    await want.preload();
    assert.deepEqual(want.toArray.map((r) => r.id), ["b", "c", "a", "d"]);
    await got.preload();
    assert.deepEqual(got.toArray.map((r) => r.id), ["b", "c", "a", "d"]);
    await Promise.all([got.cleanup(), want.cleanup(), target.cleanup(), reference.cleanup()]);
  } finally {
    await kv.close();
  }
});
