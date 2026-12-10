import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/query-core";
import { createQueryPersister, queryStore } from "../src/index.js";
import { preload, restore } from "../src/preload.js";
import { z } from "zod";

const strings = z.array(z.string());

// A server has no window, and every request shares module state.
test("ignores a scope on a server, and clears, preloads and restores without opening the store", async () => {
  let opens = 0;
  Object.defineProperty(globalThis, "indexedDB", {
    get() {
      opens++;
      throw new Error("no store on a server");
    },
  });
  const store = queryStore({ name: "server" });
  const cache = createQueryPersister({ store });

  cache.scope({ version: "build-1", owner: ["user-1"] });
  const list = await new QueryClient().fetchQuery<string[]>({ queryKey: ["list"], queryFn: () => ["api"], persister: cache.persister(strings) });
  await cache.clear();
  preload(store, "/list");
  await restore(new QueryClient(), store, { schemaFor: () => strings });

  assert.deepEqual(list, ["api"]);
  assert.equal(await cache.get(["list"], strings), undefined);
  assert.equal(opens, 0);
});
