import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { afterEach, describe, mock, test } from "node:test";
import type { Db } from "@opfs-lsm/kv";
import { openHarnessDb } from "@opfs-lsm/kv/testing";
import {
  QueryClient,
  QueryObserver,
  type QueryKey,
  type QueryObserverOptions,
} from "@tanstack/query-core";
import { createQueryPersister, type QueryPersisterOptions } from "../src/index.ts";

// The persister is off on a server, where there is no window.
Object.assign(globalThis, { window: globalThis });

const DAY_MS = 24 * 60 * 60 * 1000;
const scope = { version: "build-1", owner: ["user-1", "org-a"] };
const listKey = ["dashboards", "list"];

const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  mock.timers.reset();
});

/** A persister on a new in-memory database, as a browser's would be, and that database. */
function setup(options: Partial<QueryPersisterOptions> = {}) {
  const name = options.name ?? `t${randomUUID().slice(0, 8)}`;
  let db: Db | undefined;
  const open = options.openDb ?? (() => openHarnessDb({ name, forceMemory: true }));
  const cache = createQueryPersister({
    ...options,
    name,
    openDb: async () => (db = await open()),
  });
  cleanups.push(async () => {
    await cache.clear();
    await db?.close();
  });
  const keys = async () => {
    const found: string[] = [];
    if (db) for await (const { key } of db.range()) found.push(new TextDecoder().decode(key));
    return found;
  };
  return { cache, keys };
}

const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => (resolve = settle));
  return { promise, resolve };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Lets a scheduled write land, for checks that nothing was stored. */
const settle = () => wait(20);
/** Answers after the stored result has been read. */
const later = <T>(answer: () => T) => wait(50).then(answer);

async function waitFor(check: () => unknown, timeoutMs = 1000) {
  const until = performance.now() + timeoutMs;
  for (;;) {
    try {
      return await check();
    } catch (error) {
      if (performance.now() > until) throw error;
      await wait(5);
    }
  }
}

/** One visit: a page that fetches `list` under `queryKey`, which stores it. */
async function visit(cache: ReturnType<typeof setup>["cache"], list: string[], queryKey: QueryKey = listKey) {
  await client().fetchQuery<string[]>({ queryKey, queryFn: () => list, persister: cache.persister });
  await waitFor(async () => assert.deepEqual(await cache.get(queryKey), list));
}

/** A component that shows the query: every data value it rendered. */
function observe(queryClient: QueryClient, options: QueryObserverOptions<string[], Error, string[], string[], QueryKey>) {
  const shown: (string[] | undefined)[] = [];
  const observer = new QueryObserver(queryClient, options);
  cleanups.push(observer.subscribe((result) => shown.push(result.data)));
  return { shown, latest: () => observer.getCurrentResult() };
}

describe("a query with a scope", () => {
  test("shows the stored result while it fetches the current one, then the fetched one", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout", "web"]);
    const fresh = deferred<string[]>();

    const { latest } = observe(client(), { queryKey: listKey, queryFn: () => fresh.promise, persister: cache.persister });

    await waitFor(() => assert.deepEqual(latest().data, ["checkout", "web"]));
    fresh.resolve(["api", "web"]);
    await waitFor(() => assert.deepEqual(latest().data, ["api", "web"]));
    await waitFor(async () => assert.deepEqual(await cache.get(listKey), ["api", "web"]));
  });

  test("fetches the current result once, even when the stored one is within staleTime", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    let calls = 0;

    const { latest } = observe(client(), {
      queryKey: listKey,
      queryFn: async () => (calls++, ["api"]),
      staleTime: 60_000,
      persister: cache.persister,
    });

    await waitFor(() => assert.deepEqual(latest().data, ["api"]));
    await settle();
    assert.equal(calls, 1);
  });

  test("gives a loader the stored result, then fetches the current one", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    const queryClient = client();
    let calls = 0;

    const list = await queryClient.ensureQueryData({
      queryKey: listKey,
      queryFn: () => (calls++, later(() => ["api"])),
      persister: cache.persister,
    });

    assert.deepEqual(list, ["checkout"]);
    await waitFor(() => assert.deepEqual(queryClient.getQueryData(listKey), ["api"]));
    assert.equal(calls, 1);
  });

  test("returns the current result when it answers before the stored one is read", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout"]);

    const list = await client().fetchQuery<string[]>({ queryKey: listKey, queryFn: async () => ["api"], persister: cache.persister });

    assert.deepEqual(list, ["api"]);
  });

  test("returns the stored result when the request fails before it is read, and keeps the error", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    const queryClient = client();

    const list = await queryClient.ensureQueryData({
      queryKey: listKey,
      queryFn: async (): Promise<string[]> => {
        throw new Error("offline");
      },
      persister: cache.persister,
    });

    assert.deepEqual(list, ["checkout"]);
    await waitFor(() => assert.deepEqual(queryClient.getQueryState(listKey)?.error, new Error("offline")));
  });

  test("keeps a failed refresh on the query, not as an unhandled rejection", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    const queryClient = client();

    try {
      await queryClient.ensureQueryData({
        queryKey: listKey,
        queryFn: () =>
          later((): string[] => {
            throw new Error("offline");
          }),
        persister: cache.persister,
      });
      await waitFor(() => assert.deepEqual(queryClient.getQueryState(listKey)?.error, new Error("offline")));
      await settle();
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    assert.deepEqual(queryClient.getQueryData(listKey), ["checkout"]);
    assert.deepEqual(unhandled, []);
  });

  test("deletes a stored result once its refresh failed", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["deleted-dashboard"]);
    const queryClient = client();

    await queryClient.ensureQueryData({
      queryKey: listKey,
      queryFn: () =>
        later((): string[] => {
          throw new Error("not found");
        }),
      persister: cache.persister,
    });

    await waitFor(() => assert.equal(queryClient.getQueryState(listKey)?.status, "error"));
    await waitFor(async () => assert.equal(await cache.get(listKey), undefined));
  });

  test("keeps a stored result when the page cancels its refresh", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    const queryClient = client();
    queryClient.setQueryData(listKey, ["checkout"]);
    let started = false;

    const refresh = queryClient
      .fetchQuery<string[]>({
        queryKey: listKey,
        queryFn: ({ signal }) =>
          new Promise<string[]>((_resolve, reject) => {
            started = true;
            signal.addEventListener("abort", () => reject(signal.reason));
          }),
        persister: cache.persister,
      })
      .catch(() => {});
    await waitFor(() => assert.ok(started));
    await queryClient.cancelQueries({ queryKey: listKey });
    await refresh;
    await settle();

    assert.deepEqual(await cache.get(listKey), ["checkout"]);
  });

  test("starts a query whose key changed since the last visit from the result stored under persisterAs", async () => {
    const { cache } = setup();
    cache.scope(scope);
    const persistKey = ["panel", "now-1h", "now"];
    await client().fetchQuery<string[]>({
      queryKey: ["panel", "2026-12-01T10:00:00Z"],
      queryFn: async () => ["at-ten"],
      persister: cache.persisterAs(persistKey),
    });
    await waitFor(async () => assert.deepEqual(await cache.get(persistKey), ["at-ten"]));
    const fresh = deferred<string[]>();

    const { latest } = observe(client(), {
      queryKey: ["panel", "2026-12-02T09:00:00Z"],
      queryFn: () => fresh.promise,
      persister: cache.persisterAs(persistKey),
    });

    await waitFor(() => assert.deepEqual(latest().data, ["at-ten"]));
    fresh.resolve(["at-nine"]);
    await waitFor(() => assert.deepEqual(latest().data, ["at-nine"]));
    await waitFor(async () => assert.deepEqual(await cache.get(persistKey), ["at-nine"]));
  });

  test("never stores what setQueryData wrote", async () => {
    const { cache } = setup();
    cache.scope(scope);

    client().setQueryData(listKey, ["optimistic"]);
    await settle();

    assert.equal(await cache.get(listKey), undefined);
  });

  test("stores a result for the owner whose request made it, after the scope moved on", async () => {
    const { cache } = setup();
    cache.scope(scope);
    const slow = deferred<string[]>();
    const request = client().fetchQuery<string[]>({ queryKey: listKey, queryFn: () => slow.promise, persister: cache.persister });

    cache.scope({ ...scope, owner: ["user-1", "org-b"] });
    slow.resolve(["org-a-dashboard"]);
    await request;
    await settle();

    assert.equal(await cache.get(listKey), undefined);
    cache.scope(scope);
    assert.deepEqual(await cache.get(listKey), ["org-a-dashboard"]);
  });

  test("keeps the newer result when an older request answers last", async () => {
    const { cache } = setup();
    cache.scope(scope);
    const older = deferred<string[]>();
    let calls = 0;
    const queryClient = client();
    const { latest } = observe(queryClient, {
      queryKey: listKey,
      // The first request ignores its signal and answers after the second.
      queryFn: () => (calls++ === 0 ? older.promise : Promise.resolve(["newer"])),
      persister: cache.persister,
    });
    await waitFor(() => assert.equal(calls, 1));

    await queryClient.cancelQueries();
    await queryClient.refetchQueries({ type: "active" });
    await waitFor(() => assert.deepEqual(latest().data, ["newer"]));
    await waitFor(async () => assert.deepEqual(await cache.get(listKey), ["newer"]));
    older.resolve(["older"]);
    await settle();

    assert.deepEqual(await cache.get(listKey), ["newer"]);
  });

  test("stores a result whose scope was set again to the same owner", async () => {
    const { cache } = setup();
    cache.scope(scope);
    const slow = deferred<string[]>();
    const request = client().fetchQuery<string[]>({ queryKey: listKey, queryFn: () => slow.promise, persister: cache.persister });

    cache.scope(undefined);
    cache.scope({ ...scope });
    slow.resolve(["checkout"]);
    await request;

    await waitFor(async () => assert.deepEqual(await cache.get(listKey), ["checkout"]));
  });

  for (const [what, other] of [
    ["owner", { ...scope, owner: ["user-2", "org-a"] }],
    ["version", { ...scope, version: "build-2" }],
  ] as const) {
    test(`does not show a result to another ${what}`, async () => {
      const { cache } = setup();
      cache.scope(scope);
      await visit(cache, ["checkout"]);

      cache.scope(other);
      assert.equal(await cache.get(listKey), undefined);
    });
  }

  test("forgets a result after maxAgeMs", async () => {
    const { cache } = setup({ maxAgeMs: DAY_MS });
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    const now = Date.now();
    mock.timers.enable({ apis: ["Date"], now });

    mock.timers.setTime(now + DAY_MS - 1000);
    assert.deepEqual(await cache.get(listKey), ["checkout"]);
    mock.timers.setTime(now + DAY_MS + 1000);
    assert.equal(await cache.get(listKey), undefined);
  });
});

describe("fetchCurrent", () => {
  test("returns the fetched result, never the stored one, and stores it", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["deleted-dashboard"]);
    let calls = 0;

    const list = await cache.fetchCurrent(client(), { queryKey: listKey, queryFn: async () => (calls++, ["checkout"]) });

    assert.deepEqual(list, ["checkout"]);
    assert.equal(calls, 1);
    await waitFor(async () => assert.deepEqual(await cache.get(listKey), ["checkout"]));
  });

  test("stores what it fetched when the scope ends right after", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["deleted-dashboard"]);

    await cache.fetchCurrent(client(), { queryKey: listKey, queryFn: async () => ["checkout"] });
    cache.scope(undefined);
    await settle();

    cache.scope(scope);
    assert.deepEqual(await cache.get(listKey), ["checkout"]);
  });
});

describe("a store that fails", () => {
  test("leaves the query working when the store fails to open", async () => {
    const { cache } = setup({ openDb: () => Promise.reject(new DOMException("blocked", "InvalidStateError")) });
    cache.scope(scope);

    const { latest } = observe(client(), { queryKey: listKey, queryFn: async () => ["api"], persister: cache.persister });

    await waitFor(() => assert.deepEqual(latest().data, ["api"]));
    await cache.clear();
  });

  test("sends the request without waiting for a store that never answers", async () => {
    const { cache } = setup({ openDb: () => new Promise(() => {}) });
    cache.scope(scope);
    let calls = 0;

    const { latest } = observe(client(), { queryKey: listKey, queryFn: async () => (calls++, ["api"]), persister: cache.persister });

    await settle();
    assert.equal(calls, 1);
    await waitFor(() => assert.deepEqual(latest().data, ["api"]), 200);
  });

  test("lets the query and clear finish after timeoutMs when the store never answers", async () => {
    const { cache } = setup({ openDb: () => new Promise(() => {}), timeoutMs: 100 });
    cache.scope(scope);

    const result = await client().fetchQuery<string[]>({ queryKey: listKey, queryFn: async () => ["api"], persister: cache.persister });

    assert.deepEqual(result, ["api"]);
    await cache.clear();
  });
});

describe("the first scope of a page", () => {
  test("removes what any owner stored past maxAgeMs or with another version", async () => {
    const name = `t${randomUUID().slice(0, 8)}`;
    const earlier = setup({ name });
    earlier.cache.scope({ ...scope, owner: ["user-1", "org-left"] });
    await visit(earlier.cache, ["left"]);
    earlier.cache.scope({ ...scope, version: "build-0" });
    await visit(earlier.cache, ["old-build"]);
    earlier.cache.scope(undefined);
    const now = Date.now();
    mock.timers.enable({ apis: ["Date"], now: now + 7 * DAY_MS + 1000 });

    // The next page load.
    const { cache, keys } = setup({ name });
    cache.scope(scope);
    await visit(cache, ["current"]);

    await waitFor(async () => assert.equal((await keys()).length, 1));
    assert.deepEqual(await cache.get(listKey), ["current"]);
  });
});

describe("a query without a scope", () => {
  test("does not read a stored result", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    cache.scope(undefined);

    const { shown, latest } = observe(client(), { queryKey: listKey, queryFn: async () => ["api"], persister: cache.persister });

    await waitFor(() => assert.deepEqual(latest().data, ["api"]));
    assert.ok(!shown.some((data) => data?.[0] === "checkout"));
    cache.scope(scope);
    assert.deepEqual(await cache.get(listKey), ["checkout"]);
  });

  test("does not store its result", async () => {
    const { cache } = setup();

    await client().fetchQuery<string[]>({ queryKey: listKey, queryFn: () => ["from-nowhere"], persister: cache.persister });
    await settle();

    cache.scope(scope);
    assert.equal(await cache.get(listKey), undefined);
  });
});

describe("clear", () => {
  test("removes the results of every owner", async () => {
    const { cache } = setup();
    const other = { ...scope, owner: ["user-2", "org-b"] };
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    cache.scope(other);
    await visit(cache, ["web"]);

    await cache.clear();

    cache.scope(scope);
    assert.equal(await cache.get(listKey), undefined);
    cache.scope(other);
    assert.equal(await cache.get(listKey), undefined);
  });

  test("stops a request still in flight from storing its result", async () => {
    const { cache } = setup();
    cache.scope(scope);
    const slow = deferred<string[]>();
    const request = client().fetchQuery<string[]>({ queryKey: listKey, queryFn: () => slow.promise, persister: cache.persister });

    await cache.clear();
    slow.resolve(["checkout"]);
    await request;
    await settle();

    cache.scope(scope);
    assert.equal(await cache.get(listKey), undefined);
  });

  test("removes a result whose write started while the store was still opening", async () => {
    const opening = deferred<void>();
    const name = `t${randomUUID().slice(0, 8)}`;
    const { cache, keys } = setup({
      name,
      openDb: async () => {
        await opening.promise;
        return openHarnessDb({ name, forceMemory: true });
      },
    });
    cache.scope(scope);
    const write = cache.set(listKey, ["checkout"]);
    await settle();

    const cleared = cache.clear();
    opening.resolve();
    await Promise.all([write, cleared]);

    assert.deepEqual(await keys(), []);
  });

  test("in another tab turns this tab's persister off and empties the store", async () => {
    const name = `t${randomUUID().slice(0, 8)}`;
    const { cache } = setup({ name });
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    const otherTab = new BroadcastChannel(`opfs-lsm-tanstack-query:${name}`);
    cleanups.push(() => otherTab.close());

    otherTab.postMessage("clear");

    await waitFor(async () => assert.equal(await cache.get(listKey), undefined));
    cache.scope(scope);
    await waitFor(async () => assert.equal(await cache.get(listKey), undefined));
  });
});
