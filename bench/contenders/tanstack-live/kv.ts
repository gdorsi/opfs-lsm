import { collection, defineSchema, openDocStore } from "@opfs-lsm/docstore";
import { docstoreCollectionOptions } from "@opfs-lsm/tanstack-db";
import { createCollection } from "@tanstack/db";
import type { Db } from "@opfs-lsm/kv";
import type { LiveStore } from "../../core/families.ts";
import { defineContender } from "../../core/types.ts";
import type { Issue, Label, Project, User } from "../../datasets/tracker/types.ts";
import { kvCommon, openKv } from "../../page/kv.ts";
import { createIndexes, liveOps, writeHeld, type Collections } from "../../page/tanstack-live.ts";

const schema = defineSchema({
  version: 1,
  collections: { users: collection<User>(), projects: collection<Project>(), labels: collection<Label>(), issues: collection<Issue>() },
});

/** The store over an open kv, so the read test can run it on the kv harness in Node. */
export async function kvLive(kv: Db): Promise<LiveStore> {
  const store = await openDocStore({ db: kv, ...schema });
  const c: Collections = {
    users: createCollection(docstoreCollectionOptions({ collection: store.collection("users") })),
    projects: createCollection(docstoreCollectionOptions({ collection: store.collection("projects") })),
    labels: createCollection(docstoreCollectionOptions({ collection: store.collection("labels") })),
    issues: createCollection(docstoreCollectionOptions({ collection: store.collection("issues") })),
  };
  createIndexes(c, { onDemand: false });
  await Promise.all(Object.values(c).map((col) => col.preload()));
  const common = kvCommon(kv);
  return {
    ...common,
    ...liveOps(c, writeHeld(c)),
    close: async () => {
      await Promise.all(Object.values(c).map((col) => col.cleanup()));
      await common.close();
    },
  };
}

export default defineContender({
  family: "tanstack-live",
  durability: "idb-default",
  fastPath:
    "docstoreCollectionOptions, eager, a collection per entity on openDocStore on openDb, no docstore indexes; TanStack BTree indexes on the issue fields the screens filter and sort by; preload() reads each collection from one view; insert, update and delete in one createTransaction whose mutationFn calls utils.acceptMutations = one docstore write (modifyMany, which reads the rows in its transaction, when deletes mix with other changes)",
  engine: true,
  open: async (name) => kvLive(await openKv(name)),
});
