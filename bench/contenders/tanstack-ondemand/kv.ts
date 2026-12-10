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
  // The createIndex calls of the SQLite contender: TanStack picks a query's rows from those it holds, and reads a page
  // in order, through its own indexes; without one it scans and sorts every row it holds.
  for (const field of ["owner", "createdAt", "id"] as const) todos.createIndex((t) => t[field], { indexType: BTreeIndex });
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
    "docstoreCollectionOptions with syncMode on-demand on openDocStore on openDb; one docstore index byOwner on [owner, createdAt]; a live query loads its rows through that index, or by id; TanStack BTree indexes on owner, createdAt and id, as on SQLite; writes as in tanstack/kv",
  engine: true,
  open: async (name) => kvOnDemand(await openKv(name)),
});
