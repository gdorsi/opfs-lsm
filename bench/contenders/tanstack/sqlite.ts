import { createBrowserWASQLitePersistence, openBrowserWASQLiteOPFSDatabase, persistedCollectionOptions } from "@tanstack/browser-db-sqlite-persistence";
import { createCollection } from "@tanstack/db";
import type { Todo } from "../../core/families.ts";
import { defineContender } from "../../core/types.ts";
import { collectionOps } from "../../page/tanstack.ts";

export default defineContender({
  family: "tanstack",
  durability: "sqlite-full",
  fastPath:
    "persistedCollectionOptions with syncMode eager on createBrowserWASQLitePersistence (wa-sqlite, OPFSCoopSyncVFS, in a dedicated WebWorker), SQLite's default settings; insert/update/delete with an array = one TanStack transaction = one SQLite transaction; settled on tx.when('settled'); preload() reads every row",
  engine: false,
  async open(name) {
    const database = await openBrowserWASQLiteOPFSDatabase({ databaseName: `tanstack-${name}.sqlite` });
    const todos = createCollection(
      persistedCollectionOptions<Todo, string>({
        id: "todos",
        getKey: (t) => t.id,
        persistence: createBrowserWASQLitePersistence({ database }),
        schemaVersion: 1,
        syncMode: "eager",
      }),
    );
    await todos.preload();
    return {
      ...collectionOps(todos),
      settle: async () => {},
      stats: async () => undefined,
      close: async () => {
        await todos.cleanup();
        await database.close?.();
      },
    };
  },
});
