import assert from "node:assert/strict";
import { describe, mock, test } from "node:test";
import { DAY_MS } from "../src/store.js";
import { CancelledError, QueryClient } from "@tanstack/query-core";
import { preload, restore } from "../src/preload.js";
import {
  client,
  deferred,
  lastVisit,
  later,
  leavePage,
  listKey,
  local,
  observe,
  onCleanup,
  reloaded,
  scope,
  setItem,
  setup,
  settle,
  slowOpen,
  strings,
  visiting,
  waitFor,
  wipeAsAnotherTab,
} from "./helpers.js";

describe("preload and restore", () => {
  test("put the stored result in the client before any observer, invalidated, then the query refetches", async () => {
    const { cache, store } = await lastVisit();
    const storedAt = Date.now();
    const fresh = deferred<string[]>();
    cache.scope(scope);
    let calls = 0;

    preload(store);
    const queryClient = client();
    await restore(queryClient, store, { schemaFor: () => strings });

    const state = queryClient.getQueryState(listKey);
    assert.deepEqual(queryClient.getQueryData(listKey), ["checkout", "web"]);
    assert.equal(state?.isInvalidated, true);
    assert.ok(state && Math.abs(state.dataUpdatedAt - storedAt) < 5000);
    // The app mounts: the first result already has data, and the query still fetches.
    const { shown, latest } = observe(queryClient, {
      queryKey: listKey,
      queryFn: () => (calls++, fresh.promise),
      staleTime: 60_000,
      persister: cache.persister(strings),
    });
    assert.deepEqual(latest().data, ["checkout", "web"]);
    assert.equal(latest().status, "success");
    await waitFor(() => assert.equal(calls, 1));
    fresh.resolve(["api"]);
    await waitFor(() => assert.deepEqual(latest().data, ["api"]));
    assert.ok(shown.every((data) => data !== undefined));
    await settle();
    assert.equal(calls, 1);
  });

  test("are never what fetchCurrent returns", async () => {
    const { cache, store } = await lastVisit();
    cache.scope(scope);
    preload(store);
    const queryClient = client();
    await restore(queryClient, store, { schemaFor: () => strings });
    const options = { queryKey: listKey, queryFn: () => later(() => ["api"]), staleTime: "static" as const };

    const cancelled = assert.rejects(cache.fetchCurrent(queryClient, options), CancelledError);
    await queryClient.cancelQueries({ queryKey: listKey });
    await cancelled;

    assert.deepEqual(await cache.fetchCurrent(queryClient, options), ["api"]);
  });

  test("write only storedAt when the refetch of a restored result returns the same text", async () => {
    const { cache, store } = await lastVisit();
    cache.scope(scope);
    const start = Date.now();
    mock.timers.enable({ apis: ["Date"], now: start + 5000 });
    const puts: string[] = [];
    const put = IDBObjectStore.prototype.put;
    mock.method(IDBObjectStore.prototype, "put", function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      puts.push(this.name);
      return put.apply(this, args);
    });

    preload(store);
    const queryClient = client();
    await restore(queryClient, store, { schemaFor: () => strings });
    const { latest } = observe(queryClient, { queryKey: listKey, queryFn: () => later(() => ["checkout", "web"]), persister: cache.persister(strings) });
    await waitFor(() => assert.equal(latest().fetchStatus, "idle"));

    await waitFor(() => assert.deepEqual(puts, ["t"]));
    assert.deepEqual(await cache.get(listKey, strings), ["checkout", "web"]);
  });

  test("find the page by pathname and search", async () => {
    const { store } = await lastVisit();
    for (const [href, found] of [
      ["/dash?x=1", true],
      ["http://app.test/dash?x=1#top", true],
      ["/dash?x=2", false],
      ["/dash", false],
      ["/other", false],
    ] as const) {
      const queryClient = new QueryClient();
      preload(store, href);
      await restore(queryClient, store, { schemaFor: () => strings });
      assert.equal(queryClient.getQueryData(listKey) !== undefined, found, href);
    }
  });

  test("restore nothing for a page with no list, and a list whose result was deleted", async () => {
    const { cache, store } = await lastVisit();
    const queryClient = client();

    preload(store, "/never-visited");
    await restore(queryClient, store, { schemaFor: () => strings });
    assert.equal(queryClient.getQueryData(listKey), undefined);

    cache.scope(scope);
    await cache.clear();
    visiting("/dash?x=1");
    // clear removed the page lists too.
    preload(store);
    await restore(queryClient, store, { schemaFor: () => strings });
    assert.equal(queryClient.getQueryData(listKey), undefined);
  });

  test("restore nothing when the page list names a result that is no longer stored", async () => {
    const { cache, store } = await lastVisit();
    cache.scope(scope);
    mock.timers.enable({ apis: ["Date"], now: Date.now() + 8 * DAY_MS });
    const queryClient = client();

    preload(store);
    await restore(queryClient, store, { schemaFor: () => strings });

    assert.equal(queryClient.getQueryData(listKey), undefined);
  });

  test("do not show a result to an app whose scope is another owner's", async () => {
    const { cache, store } = await lastVisit();
    const fresh = deferred<string[]>();

    preload(store);
    cache.scope({ ...scope, owner: ["user-2", "org-b"] });
    const { shown, latest } = observe(client(), { queryKey: listKey, queryFn: () => fresh.promise, persister: cache.persister(strings) });
    await settle();
    fresh.resolve(["api"]);
    await waitFor(() => assert.deepEqual(latest().data, ["api"]));

    assert.ok(!shown.some((data) => data?.[0] === "checkout"));
  });

  test("do not show a preloaded result after clear wiped the store", async () => {
    const { cache, store } = await lastVisit();
    const fresh = deferred<string[]>();
    preload(store);
    cache.scope(scope);
    await settle();

    await cache.clear();
    cache.scope(scope);
    const { shown, latest } = observe(client(), { queryKey: listKey, queryFn: () => fresh.promise, persister: cache.persister(strings) });
    await settle();
    fresh.resolve(["api"]);
    await waitFor(() => assert.deepEqual(latest().data, ["api"]));

    assert.ok(!shown.some((data) => data?.[0] === "checkout"));
  });

  test("do not show a preloaded result after another tab's clear wiped the store", async () => {
    const { cache, name, store } = await lastVisit();
    const fresh = deferred<string[]>();
    preload(store);
    cache.scope(scope);
    await settle();

    await wipeAsAnotherTab(name);
    const announce = new BroadcastChannel(`opfs-lsm-tanstack-query:${name}`);
    onCleanup(() => announce.close());
    announce.postMessage("clear");
    await settle();
    cache.scope(scope);
    const { shown, latest } = observe(client(), { queryKey: listKey, queryFn: () => fresh.promise, persister: cache.persister(strings) });
    await settle();
    fresh.resolve(["api"]);
    await waitFor(() => assert.deepEqual(latest().data, ["api"]));

    assert.ok(!shown.some((data) => data?.[0] === "checkout"));
  });

  test("hand a result that came after the timeout to its query through the persister, once", async () => {
    const { cache, store } = await lastVisit();
    cache.scope(scope);
    slowOpen(100);
    const queryClient = client();
    const fresh = deferred<string[]>();

    preload(store);
    await restore(queryClient, store, { schemaFor: () => strings, timeoutMs: 10 });
    assert.equal(queryClient.getQueryData(listKey), undefined);
    const { latest } = observe(queryClient, { queryKey: listKey, queryFn: () => fresh.promise, persister: cache.persister(strings) });

    await waitFor(() => assert.deepEqual(latest().data, ["checkout", "web"]));
    fresh.resolve(["api"]);
    await waitFor(() => assert.deepEqual(latest().data, ["api"]));
  });

  test("leave a result older than maxAgeMs out of the client", async () => {
    const { store } = await lastVisit(undefined, { maxAgeMs: DAY_MS });
    mock.timers.enable({ apis: ["Date"], now: Date.now() + DAY_MS + 1000 });
    const queryClient = client();

    preload(store);
    await restore(queryClient, store, { schemaFor: () => strings });

    assert.equal(queryClient.getQueryData(listKey), undefined);
  });
});

describe("the page list", () => {
  const pagesOf = (name: string) => JSON.parse(local(`${name}.pages`) ?? "null");

  test("holds the key of each persister query the page read, under its URL, once the page settled", async () => {
    const { cache, name } = setup();
    cache.scope(scope);
    const queryClient = client();

    await queryClient.fetchQuery<string[]>({ queryKey: ["a", 1], queryFn: () => ["a"], persister: cache.persister(strings) });
    await queryClient.fetchQuery<string[]>({ queryKey: ["b"], queryFn: () => ["b"], persister: cache.persister(strings) });
    await queryClient.fetchQuery<string[]>({ queryKey: ["panel", "now"], queryFn: () => ["c"], persister: cache.persisterAs(["panel", "last"], strings) });
    await cache.fetchCurrent(queryClient, { queryKey: ["current"], queryFn: () => ["d"] });

    await waitFor(() => assert.deepEqual(pagesOf(name).urls["/dash?x=1"].keys, [["a", 1], ["b"]]));
    assert.equal(pagesOf(name).scope, JSON.stringify([scope.version, scope.owner]));
  });

  test("is written again on pagehide, only when it changed", async () => {
    const { cache, name } = setup();
    cache.scope(scope);
    const queryClient = client();
    await queryClient.fetchQuery<string[]>({ queryKey: ["a"], queryFn: () => ["a"], persister: cache.persister(strings) });
    await waitFor(() => assert.deepEqual(pagesOf(name).urls["/dash?x=1"].keys, [["a"]]));
    const writes = () => setItem.mock.calls.filter((call) => call.arguments[0] === `${name}.pages`).length;
    const before = writes();

    leavePage();
    assert.equal(writes(), before);
    await queryClient.fetchQuery<string[]>({ queryKey: ["late"], queryFn: () => ["late"], persister: cache.persister(strings) });
    leavePage();

    assert.deepEqual(pagesOf(name).urls["/dash?x=1"].keys, [["a"], ["late"]]);
    assert.equal(writes(), before + 1);
  });

  test("is emptied when the scope changes, and keeps the 50 most recent URLs", async () => {
    const { cache, name } = setup();
    cache.scope(scope);
    const queryClient = client();
    const start = Date.now();
    mock.timers.enable({ apis: ["Date"], now: start });
    for (let i = 0; i < 52; i++) {
      visiting(`/page/${i}`);
      await queryClient.fetchQuery<string[]>({ queryKey: ["page", i], queryFn: () => [String(i)], persister: cache.persister(strings) });
      await waitFor(() => {
        leavePage();
        assert.ok(pagesOf(name)?.urls[`/page/${i}`]);
      });
      mock.timers.setTime(start + (i + 1) * 10);
    }
    assert.deepEqual(Object.keys(pagesOf(name).urls).length, 50);
    assert.equal(pagesOf(name).urls["/page/0"], undefined);
    assert.ok(pagesOf(name).urls["/page/51"]);

    cache.scope({ ...scope, owner: ["user-2"] });

    await waitFor(() => assert.deepEqual(pagesOf(name).urls, {}));
  });

  test("lists again, under the next scope, a query the page read under the one before", async () => {
    const { cache, name } = setup();
    cache.scope(scope);
    const queryClient = client();
    const read = () => queryClient.fetchQuery<string[]>({ queryKey: ["a"], queryFn: () => ["a"], persister: cache.persister(strings) });
    await read();
    await waitFor(() => assert.deepEqual(pagesOf(name).urls["/dash?x=1"].keys, [["a"]]));
    const before = pagesOf(name).scope;

    cache.scope({ ...scope, owner: ["user-2"] });
    await waitFor(() => assert.notEqual(pagesOf(name).scope, before));
    await read();
    leavePage();

    assert.deepEqual(pagesOf(name).urls["/dash?x=1"]?.keys, [["a"]]);
  });

  for (const [what, next] of [
    ["another owner", { ...scope, owner: ["user-2"] }],
    ["no owner", undefined],
  ] as const) {
    test(`of a tab still on the owner before is not preloaded once another tab moved to ${what}`, async () => {
      const { cache, name } = setup();
      cache.scope(scope);
      const queryClient = client();
      const read = (key: string) => queryClient.fetchQuery<string[]>({ queryKey: [key], queryFn: () => [key], persister: cache.persister(strings) });
      await read("a");
      await waitFor(() => assert.deepEqual(pagesOf(name).urls["/dash?x=1"].keys, [["a"]]));

      setup({ name }).cache.scope(next);
      const moved = local(`${name}.pages`);
      await read("b");
      leavePage();
      assert.equal(local(`${name}.pages`), moved);
      await waitFor(async () => assert.deepEqual(await cache.get(["b"], strings), ["b"]));

      const { store } = setup({ name: await reloaded(name) });
      const restored = client();
      preload(store);
      await restore(restored, store, { schemaFor: () => strings });
      assert.deepEqual(restored.getQueryCache().getAll(), []);
    });
  }

  test("of an earlier version is not preloaded, as its owner can be the one before", async () => {
    const { store, name } = await lastVisit();
    const { scope: owner, urls } = pagesOf(name);
    localStorage.setItem(`${name}.pages`, JSON.stringify({ scope: owner, pages: urls }));
    const queryClient = client();

    preload(store);
    await restore(queryClient, store, { schemaFor: () => strings });

    assert.deepEqual(queryClient.getQueryCache().getAll(), []);
  });

  test("keeps what the page read when the scope is set again to the same values", async () => {
    const { cache, name } = setup();
    cache.scope(scope);
    const queryClient = client();
    const read = (key: string) => queryClient.fetchQuery<string[]>({ queryKey: [key], queryFn: () => [key], persister: cache.persister(strings) });
    await read("a");
    await read("b");
    await waitFor(() => assert.deepEqual(pagesOf(name).urls["/dash?x=1"].keys, [["a"], ["b"]]));

    cache.scope({ ...scope });
    await read("c");

    await waitFor(() => {
      leavePage();
      assert.deepEqual(pagesOf(name).urls["/dash?x=1"].keys, [["a"], ["b"], ["c"]]);
    });
  });
});
