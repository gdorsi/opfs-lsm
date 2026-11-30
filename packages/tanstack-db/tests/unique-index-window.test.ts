import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { collection, defineSchema, DocStoreError, openDocStore } from "@opfs-lsm/docstore";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { createCollection, createLiveQueryCollection, localOnlyCollectionOptions, type Collection } from "@tanstack/db";
import { docstoreCollectionOptions } from "../src/index.ts";

type User = { id: string; name: string; email?: string | null };

const schema = defineSchema({
  version: 1,
  collections: { users: collection<User>().unique("byEmail", "email") },
});

test("a unique index takes one null only, so an optional unique field must be left out", async () => {
  const kv = await openHarnessDb({ name: `db${randomUUID().slice(0, 8)}`, forceMemory: true, maxWalBytes: 1 << 30 });
  try {
    const users = (await openDocStore(kv, schema)).collection("users");
    await users.put({ id: "u1", name: "Ada", email: null });
    await assert.rejects(users.put({ id: "u2", name: "Bob", email: null }), (e) => e instanceof DocStoreError && e.code === "unique");
  } finally {
    await kv.close();
  }
});

test("an on-demand window ordered by a unique field shows the users without that field, as TanStack does", async () => {
  const kv = await openHarnessDb({ name: `db${randomUUID().slice(0, 8)}`, forceMemory: true, maxWalBytes: 1 << 30 });
  try {
    const users = (await openDocStore(kv, schema)).collection("users");
    const docs: User[] = [
      { id: "u1", name: "Ada", email: "ada@x" },
      { id: "u2", name: "Bob", email: "bob@x" },
      { id: "u3", name: "Cy" }, // no email: the unique index forbids a second null
      { id: "u4", name: "Di" },
    ];
    await users.putMany(docs);
    const target = createCollection(docstoreCollectionOptions({ collection: users, syncMode: "on-demand" }));
    const reference = createCollection(localOnlyCollectionOptions({ getKey: (d: User) => d.id, initialData: docs }));
    const window = (source: Collection<User, string, any>) =>
      createLiveQueryCollection((q) =>
        q
          .from({ u: source })
          .orderBy(({ u }) => u.email, { direction: "asc", nulls: "first", stringSort: "lexical" })
          .orderBy(({ u }) => u.id, { direction: "asc", stringSort: "lexical" })
          .limit(2),
      );
    const got = window(target);
    const want = window(reference);
    await Promise.all([got.preload(), want.preload()]);
    const ids = (c: { toArray: readonly { id: string }[] }) => c.toArray.map((r) => r.id);
    assert.deepEqual(ids(want), ["u3", "u4"]);
    assert.deepEqual(ids(got), ids(want));
    await Promise.all([got.cleanup(), want.cleanup(), target.cleanup(), reference.cleanup()]);
  } finally {
    await kv.close();
  }
});
