import {
  createBrowserWASQLitePersistence,
  openBrowserWASQLiteOPFSDatabase,
  persistedCollectionOptions,
} from "@tanstack/browser-db-sqlite-persistence";
import { createCollection } from "@tanstack/db";
import type { LiveStore } from "../../core/families.ts";
import { defineContender } from "../../core/types.ts";
import type { Issue, Label, Project, User } from "../../datasets/tracker/types.ts";
import { createIndexes, holdIds, liveOps, writeHeld, type Collections } from "../../page/tanstack-live.ts";

function persisted<T extends { id: string }>(id: string, persistence: ReturnType<typeof createBrowserWASQLitePersistence>) {
  return createCollection(persistedCollectionOptions<T, string>({ id, getKey: (r) => r.id, persistence, schemaVersion: 1, syncMode: "on-demand" }));
}

type Database = Awaited<ReturnType<typeof openBrowserWASQLiteOPFSDatabase>>;

/** The store over an open connection, so the plan test can run it on wa-sqlite in Node. */
export async function sqliteLive(database: Database): Promise<LiveStore> {
  const persistence = createBrowserWASQLitePersistence({ database });
  const c: Collections = {
    users: persisted<User>("users", persistence),
    projects: persisted<Project>("projects", persistence),
    labels: persisted<Label>("labels", persistence),
    issues: persisted<Issue>("issues", persistence),
  };
  createIndexes(c, { onDemand: true });
  // On demand, preload loads no rows but waits for the collection to be ready, so the open stays out of the first load.
  await Promise.all(Object.values(c).map((col) => col.preload()));
  return {
    ...liveOps(c, writeHeld(c, holdIds(c))),
    settle: async () => {},
    stats: async () => undefined,
    close: async () => {
      await Promise.all(Object.values(c).map((col) => col.cleanup()));
      await database.close?.();
    },
  };
}

export default defineContender({
  family: "tanstack-live",
  durability: "sqlite-full",
  fastPath:
    "persistedCollectionOptions with syncMode on-demand on createBrowserWASQLitePersistence (wa-sqlite, OPFSCoopSyncVFS, in a dedicated WebWorker), a collection per entity; createIndex on projectId, assigneeId, updatedAt and the id of issues, users and projects, which become SQLite expression indexes (no status: the screens that filter on it pin projectId or assigneeId); a batch's changes to stored rows first hold those rows with a live query on their ids, then insert, update and delete in one createTransaction whose mutationFn calls utils.acceptMutations = one SQLite transaction",
  engine: false,
  open: async (name) => sqliteLive(await openBrowserWASQLiteOPFSDatabase({ databaseName: `tanstack-live-${name}.sqlite` })),
});
