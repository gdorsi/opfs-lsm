import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { QueryClient } from "@tanstack/query-core";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import { createQueryPersister } from "../src/index.ts";

test("a query whose hash holds a lone surrogate still resolves through persisterFn with queryFn's data", async (t) => {
  const db = await openHarnessDb({ name: `tq${randomUUID().replaceAll("-", "").slice(0, 20)}`, forceMemory: true });
  t.after(() => db.close());
  // README: persisterFn writes in the background, so a write it cannot make is an unhandled rejection.
  // Collect it here instead of letting node:test count it against the test.
  const background: unknown[] = [];
  const runner = process.listeners("unhandledRejection");
  process.removeAllListeners("unhandledRejection");
  process.on("unhandledRejection", (error) => background.push(error));
  t.after(() => {
    process.removeAllListeners("unhandledRejection");
    for (const listener of runner) process.on("unhandledRejection", listener);
  });
  const persister = createQueryPersister(db);
  // Like a key over 8 KiB, a key setItem refuses is never found.
  assert.equal(await persister.retrieveQuery("search/hi \ud83d"), undefined);
  const client = new QueryClient({ defaultOptions: { queries: { gcTime: Infinity, retry: false } } });
  // Cut inside "😀": the first half is a lone high surrogate.
  const title = "hi 😀".slice(0, 4);
  let calls = 0;
  const data = await client.fetchQuery({
    queryKey: ["search", title],
    queryKeyHashFn: (key) => key.join("/"),
    queryFn: () => {
      calls++;
      return "results";
    },
    persister: persister.persisterFn,
  });
  assert.equal(data, "results");
  assert.equal(calls, 1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  for (const error of background) assert.match(String(error), /lone surrogate/);
});
