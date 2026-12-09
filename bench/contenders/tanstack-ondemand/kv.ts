import { collection, defineSchema, openDocStore } from "@opfs-lsm/docstore";
import { docstoreCollectionOptions } from "@opfs-lsm/tanstack-db";
import { BTreeIndex, createCollection } from "@tanstack/db";
import type { Db } from "@opfs-lsm/kv";
import type { OnDemandStore, Todo } from "../../core/families.ts";
import { defineContender } from "../../core/types.ts";
import { kvCommon, openKv } from "../../page/kv.ts";
import { onDemandOps } from "../../page/tanstack.ts";

const schema = defineSchema({
  version: 1,
  collections: { todos: collection<Todo>().index("byOwner", ["owner", "createdAt"]) },
});

/** The store over an open kv, so the read test can run it on the kv harness in Node. */
export async function kvOnDemand(kv: Db): Promise<OnDemandStore> {
  const todos = createCollection(
    docstoreCollectionOptions({ collection: (await openDocStore({ db: kv, ...schema })).collection("todos"), syncMode: "on-demand" }),
  );
  // TanStack reads a page in order through its own index of the rows it holds; without one it scans and sorts them.
  todos.createIndex((t) => t.createdAt, { indexType: BTreeIndex });
  await todos.preload();
  const common = kvCommon(kv);
  return {
    ...common,
    ...onDemandOps(todos),
    close: async () => {
      await todos.cleanup();
      await common.close();
    },
  };
}

export default defineContender({
  family: "tanstack-ondemand",
  durability: "idb-default",
  fastPath:
    "docstoreCollectionOptions with syncMode on-demand on openDocStore on openDb; one docstore index byOwner on [owner, createdAt]; a live query loads its rows through that index, or by id; a TanStack BTree index on createdAt for the ordered page; writes as in tanstack/kv",
  engine: true,
  open: async (name) => kvOnDemand(await openKv(name)),
});
