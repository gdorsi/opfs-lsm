import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/query-core";
import { createQueryPersister } from "../src/index.js";
import { preload, restore } from "../src/preload.js";

// A server has no window, and every request shares module state.
test("ignores a scope on a server, and clears, preloads and restores without opening the store", async () => {
  let opens = 0;
  Object.defineProperty(globalThis, "indexedDB", {
    get() {
      opens++;
      throw new Error("no store on a server");
    },
  });
  const cache = createQueryPersister({ name: "server" });

  cache.scope({ version: "build-1", owner: ["user-1"] });
  const list = await new QueryClient().fetchQuery<string[]>({ queryKey: ["list"], queryFn: () => ["api"], persister: cache.persister });
  await cache.clear();
  preload("/list");
  await restore(new QueryClient());

  assert.deepEqual(list, ["api"]);
  assert.equal(await cache.get(["list"]), undefined);
  assert.equal(opens, 0);
});

test("rejects at compile time a query whose result JSON would change", () => {
  const cache = createQueryPersister({ name: "types" });
  new QueryClient().getQueryCache().build(new QueryClient(), {
    queryKey: ["dates"],
    queryFn: () => ({ at: new Date() }),
    // @ts-expect-error -- a Date comes back from JSON as a string
    persister: cache.persister,
  });
});
