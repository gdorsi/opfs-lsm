import assert from "node:assert/strict";
import { describe, mock, test } from "node:test";
import { CancelledError, defaultScheduler, notifyManager, QueryCache, QueryClient } from "@tanstack/query-core";
import { z } from "zod";
import { DAY_MS } from "../src/store.js";
import {
  age,
  client,
  deferred,
  later,
  listKey,
  local,
  observe,
  onCleanup,
  reloaded,
  scope,
  setup,
  settle,
  slowOpen,
  storedEpoch,
  storedTimes,
  strings,
  visit,
  wipeAsAnotherTab,
  waitFor,
} from "./helpers.js";

/** The next visit of a page that stored `["stored"]` under `listKey`. */
async function storedList() {
  const { cache, name } = setup();
  cache.scope(scope);
  await visit(cache, ["stored"]);
  return { cache, name, queryClient: client() };
}

/** A `queryFn` whose nth request answers `["answer n"]`, or fails while n is at most `failures`. */
function answers({ failures = 0 } = {}) {
  let calls = 0;
  const queryFn = () => {
    const call = ++calls;
    return later((): string[] => {
      if (call <= failures) throw new Error("offline");
      return [`answer ${call}`];
    });
  };
  return { queryFn, calls: () => calls };
}

describe("a query with a scope", () => {
  test("shows the stored result while it fetches the current one, then the fetched one", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout", "web"]);
    const fresh = deferred<string[]>();

    const { latest } = observe(client(), { queryKey: listKey, queryFn: () => fresh.promise, persister: cache.persister(strings) });

    await waitFor(() => assert.deepEqual(latest().data, ["checkout", "web"]));
    fresh.resolve(["api", "web"]);
    await waitFor(() => assert.deepEqual(latest().data, ["api", "web"]));
    await waitFor(async () => assert.deepEqual(await cache.get(listKey, strings), ["api", "web"]));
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
      persister: cache.persister(strings),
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
      persister: cache.persister(strings),
    });

    assert.deepEqual(list, ["checkout"]);
    await waitFor(() => assert.deepEqual(queryClient.getQueryData(listKey), ["api"]));
    assert.equal(calls, 1);
  });

  test("returns the current result when it answers before the stored one is read", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout"]);

    const list = await client().fetchQuery<string[]>({ queryKey: listKey, queryFn: async () => ["api"], persister: cache.persister(strings) });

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
      persister: cache.persister(strings),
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
        persister: cache.persister(strings),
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
      persister: cache.persister(strings),
    });

    await waitFor(() => assert.equal(queryClient.getQueryState(listKey)?.status, "error"));
    await waitFor(async () => assert.equal(await cache.get(listKey, strings), undefined));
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
        persister: cache.persister(strings),
      })
      .catch(() => {});
    await waitFor(() => assert.ok(started));
    await queryClient.cancelQueries({ queryKey: listKey });
    await refresh;
    await settle();

    assert.deepEqual(await cache.get(listKey, strings), ["checkout"]);
  });

  test("starts a query whose key changed since the last visit from the result stored under persisterAs", async () => {
    const { cache } = setup();
    cache.scope(scope);
    const persistKey = ["panel", "now-1h", "now"];
    await client().fetchQuery<string[]>({
      queryKey: ["panel", "2026-12-01T10:00:00Z"],
      queryFn: async () => ["at-ten"],
      persister: cache.persisterAs(persistKey, strings),
    });
    await waitFor(async () => assert.deepEqual(await cache.get(persistKey, strings), ["at-ten"]));
    const fresh = deferred<string[]>();

    const { latest } = observe(client(), {
      queryKey: ["panel", "2026-12-02T09:00:00Z"],
      queryFn: () => fresh.promise,
      persister: cache.persisterAs(persistKey, strings),
    });

    await waitFor(() => assert.deepEqual(latest().data, ["at-ten"]));
    fresh.resolve(["at-nine"]);
    await waitFor(() => assert.deepEqual(latest().data, ["at-nine"]));
    await waitFor(async () => assert.deepEqual(await cache.get(persistKey, strings), ["at-nine"]));
  });

  test("never stores what setQueryData wrote", async () => {
    const { cache } = setup();
    cache.scope(scope);

    client().setQueryData(listKey, ["optimistic"]);
    await settle();

    assert.equal(await cache.get(listKey, strings), undefined);
  });

  test("stores a result for the owner whose request made it, after the scope moved on", async () => {
    const { cache } = setup();
    cache.scope(scope);
    const slow = deferred<string[]>();
    const request = client().fetchQuery<string[]>({ queryKey: listKey, queryFn: () => slow.promise, persister: cache.persister(strings) });

    cache.scope({ ...scope, owner: ["user-1", "org-b"] });
    slow.resolve(["org-a-dashboard"]);
    await request;
    await settle();

    assert.equal(await cache.get(listKey, strings), undefined);
    cache.scope(scope);
    assert.deepEqual(await cache.get(listKey, strings), ["org-a-dashboard"]);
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
      persister: cache.persister(strings),
    });
    await waitFor(() => assert.equal(calls, 1));

    await queryClient.cancelQueries();
    await queryClient.refetchQueries({ type: "active" });
    await waitFor(() => assert.deepEqual(latest().data, ["newer"]));
    await waitFor(async () => assert.deepEqual(await cache.get(listKey, strings), ["newer"]));
    older.resolve(["older"]);
    await settle();

    assert.deepEqual(await cache.get(listKey, strings), ["newer"]);
  });

  test("returns the answer of its own request after another fetch replaced the refetch of a stored result", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn, calls } = answers();
    const options = { queryKey: listKey, queryFn, persister: cache.persister(strings) };
    await queryClient.fetchQuery<string[]>(options);
    await cache.fetchCurrent(queryClient, { queryKey: listKey, queryFn });
    await settle();

    const list = await queryClient.fetchQuery<string[]>(options);

    assert.deepEqual(list, [`answer ${calls()}`]);
  });

  test("returns the answer of its own request after the scope was off", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn, calls } = answers();
    const options = { queryKey: listKey, queryFn, persister: cache.persister(strings) };
    await queryClient.fetchQuery<string[]>(options);
    cache.scope(undefined);
    await later(settle);

    cache.scope(scope);
    const list = await queryClient.fetchQuery<string[]>(options);

    assert.deepEqual(list, [`answer ${calls()}`]);
  });

  test("sends one request when it answers before the refetch of the stored result starts", async () => {
    const { cache, queryClient } = await storedList();
    const answer = deferred<string[]>();
    let calls = 0;
    const options = { queryKey: listKey, queryFn: () => (calls++, answer.promise), persister: cache.persister(strings) };
    assert.deepEqual(await queryClient.fetchQuery<string[]>(options), ["stored"]);

    answer.resolve(["current"]);
    assert.deepEqual(await queryClient.fetchQuery<string[]>(options), ["current"]);
    await settle();

    assert.equal(calls, 1);
  });

  test("never shows the answer of a fetch cancelled while it read the stored result", async () => {
    const { cache, queryClient } = await storedList();
    let calls = 0;
    // The first request ignores its signal and answers after the second.
    const queryFn = () => (++calls === 1 ? later(() => ["cancelled"]) : Promise.resolve(["current"]));
    const cancelled = queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: cache.persister(strings) }).catch(() => {});
    await queryClient.cancelQueries({ queryKey: listKey });
    await cancelled;

    await cache.fetchCurrent(queryClient, { queryKey: listKey, queryFn });
    await later(settle);

    assert.deepEqual(queryClient.getQueryData(listKey), ["current"]);
    assert.equal(calls, 2);
  });

  for (const [name, scheduler] of [["synchronous", (callback: () => void) => callback()], ["microtask", queueMicrotask]] as const) {
    test(`replaces the stored result with one request, with a ${name} notifyManager scheduler`, async () => {
      const { cache, queryClient } = await storedList();
      const { queryFn, calls } = answers();
      notifyManager.setScheduler(scheduler);
      onCleanup(() => notifyManager.setScheduler(defaultScheduler));

      const { latest } = observe(queryClient, { queryKey: listKey, queryFn, staleTime: 60_000, persister: cache.persister(strings) });

      await waitFor(() => assert.deepEqual(latest().data, ["answer 1"]));
      assert.equal(calls(), 1);
    });
  }

  test("gives fetchQuery the stored result within its staleTime, while the refetch runs and after it is cancelled", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn, calls } = answers();
    const options = { queryKey: listKey, queryFn, staleTime: 60_000, persister: cache.persister(strings) };
    await queryClient.fetchQuery<string[]>(options);

    assert.deepEqual(await queryClient.fetchQuery<string[]>(options), ["stored"]);
    await queryClient.cancelQueries({ queryKey: listKey });
    assert.deepEqual(await queryClient.fetchQuery<string[]>(options), ["stored"]);
    assert.equal(calls(), 1);
  });

  for (const failures of [0, 1]) {
    test(`gives two loaders in a row an old stored result, with the server ${failures ? "down" : "up"}`, async () => {
      const { cache, name, queryClient } = await storedList();
      await age(name, DAY_MS);
      const { queryFn } = answers({ failures });
      const options = { queryKey: listKey, queryFn, staleTime: 60_000, persister: cache.persister(strings) };

      assert.deepEqual(await queryClient.fetchQuery<string[]>(options), ["stored"]);
      assert.deepEqual(await queryClient.fetchQuery<string[]>(options), ["stored"]);
      for (let i = 0; i < 20; i++) await undefined;
      assert.deepEqual(await queryClient.fetchQuery<string[]>(options), ["stored"]);
    });
  }

  test("sends one request when a QueryCache callback refetches as the stored result lands", async () => {
    const { cache } = await storedList();
    const { queryFn, calls } = answers();
    let refetched = false;
    const queryClient: QueryClient = new QueryClient({
      queryCache: new QueryCache({
        onSuccess() {
          if (refetched) return;
          refetched = true;
          void queryClient.invalidateQueries();
        },
      }),
    });

    const { latest } = observe(queryClient, { queryKey: listKey, queryFn, persister: cache.persister(strings) });

    await waitFor(() => assert.deepEqual(latest().data, ["answer 1"]));
    await settle();
    assert.equal(calls(), 1);
  });

  test("puts the answer of the running request over what setQueryData wrote right after the stored result", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn, calls } = answers();
    const options = { queryKey: listKey, queryFn, persister: cache.persister(strings) };
    await queryClient.fetchQuery<string[]>(options);

    queryClient.setQueryData(listKey, ["written"]);
    await later(settle);

    assert.deepEqual(queryClient.getQueryData(listKey), ["answer 1"]);
    assert.equal(calls(), 1);
    assert.deepEqual(await queryClient.fetchQuery<string[]>(options), ["answer 2"]);
  });

  test("fetches behind the stored result of a query that is removed as soon as nothing uses it", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn, calls } = answers();
    const options = { queryKey: listKey, queryFn, gcTime: 0, persister: cache.persister(strings) };
    assert.deepEqual(await queryClient.fetchQuery<string[]>(options), ["stored"]);
    await settle();

    assert.deepEqual(await queryClient.fetchQuery<string[]>(options), ["answer 1"]);
    assert.equal(calls(), 1);
  });

  test("starts no refetch for a query reset right after the stored result", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn, calls } = answers();
    await queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: cache.persister(strings) });

    await queryClient.resetQueries({ queryKey: listKey });
    await later(settle);

    assert.equal(queryClient.getQueryData(listKey), undefined);
    assert.deepEqual(await cache.fetchCurrent(queryClient, { queryKey: listKey, queryFn }), ["answer 2"]);
    assert.equal(calls(), 2);
  });

  for (const [when, land] of [
    ["just", (landing: () => void) => queueMicrotask(landing)],
    ["long", (landing: () => void) => void setTimeout(landing, 20)],
  ] as const) {
    test(`replaces a stored result that lands ${when} after the app wrote the query`, async () => {
      const { cache, queryClient } = await storedList();
      const { queryFn, calls } = answers();
      const options = { queryKey: listKey, queryFn, staleTime: 60_000 };
      const persister = cache.persister(strings);
      let current: Promise<string[]> | undefined;
      // The persister has read the stored result, and the query does not hold it yet.
      const wrapped: typeof persister = async (...args) => {
        const data = await persister(...args);
        if (!current) {
          queryClient.setQueryData(listKey, ["written"]);
          current = cache.fetchCurrent(queryClient, options);
          await new Promise<void>(land);
        }
        return data;
      };
      assert.deepEqual(await queryClient.fetchQuery<string[]>({ ...options, persister: wrapped }), ["stored"]);

      assert.deepEqual(await current, ["answer 1"]);
      assert.deepEqual(queryClient.getQueryData(listKey), ["answer 1"]);
      assert.equal(calls(), 1);
    });
  }

  for (const waitMs of [0, 5]) {
    test(`sends one request behind an app's own persister that waits ${waitMs} ms first`, async () => {
      const { cache, queryClient } = await storedList();
      const { queryFn, calls } = answers();
      const persister = cache.persister(strings);
      const wrapped: typeof persister = async (...args) => {
        await (waitMs && new Promise((resolve) => setTimeout(resolve, waitMs)));
        return persister(...args);
      };
      assert.deepEqual(await queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: wrapped }), ["stored"]);

      await waitFor(() => assert.deepEqual(queryClient.getQueryData(listKey), ["answer 1"]));
      assert.equal(calls(), 1);
    });
  }

  test("never returns the stored result of a query that was removed and fetched again as it landed", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn } = answers();
    const options = { queryKey: listKey, queryFn };
    const persister = cache.persister(strings);
    const landing = deferred<undefined>();
    let current: Promise<string[]> | undefined;
    const wrapped: typeof persister = async (...args) => {
      const data = await persister(...args);
      current = cache.fetchCurrent(queryClient, options);
      landing.resolve(undefined);
      return data;
    };
    const first = queryClient.fetchQuery<string[]>({ ...options, persister: wrapped }).catch(() => {});
    await landing.promise;
    queryClient.removeQueries({ queryKey: listKey });
    await Promise.all([first, queryClient.fetchQuery<string[]>({ ...options, persister })]);

    assert.deepEqual(await current, ["answer 2"]);
  });

  test("sends a new request for another owner, not the one behind the stored result", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn } = answers();
    await queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: cache.persister(strings) });

    cache.scope({ ...scope, owner: ["user-2", "org-a"] });

    assert.deepEqual(await cache.fetchCurrent(queryClient, { queryKey: listKey, queryFn }), ["answer 2"]);
  });

  test("sends one more request when the first fetch is cancelled just before the stored result lands", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn, calls } = answers();
    const persister = cache.persister(strings);
    let current: Promise<string[]> | undefined;
    const wrapped: typeof persister = async (...args) => {
      const data = await persister(...args);
      current = cache.fetchCurrent(queryClient, { queryKey: listKey, queryFn });
      void queryClient.cancelQueries({ queryKey: listKey });
      return data;
    };
    await queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: wrapped }).catch(() => {});

    assert.deepEqual(await current, ["answer 2"]);
    assert.equal(calls(), 2);
  });

  test("keeps what the app wrote after it cancelled a first fetch whose stored result was about to land", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn, calls } = answers();
    const persister = cache.persister(strings);
    const wrapped: typeof persister = async (...args) => {
      const data = await persister(...args);
      if (!queryClient.getQueryData(listKey)) {
        void queryClient.cancelQueries({ queryKey: listKey });
        queryClient.setQueryData(listKey, ["written"]);
      }
      return data;
    };
    await queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: wrapped }).catch(() => {});
    await later(settle);

    assert.deepEqual(queryClient.getQueryData(listKey), ["written"]);
    assert.equal(calls(), 1);
  });

  for (const [change, next] of [
    ["the app wrote over it", "fetchCurrent"],
    ["a reset", "fetchQuery"],
  ] as const) {
    test(`never puts the answer behind a stored result over the one ${next} got after ${change}`, async () => {
      const { cache, queryClient } = await storedList();
      let calls = 0;
      const queryFn = () => (++calls === 1 ? later(() => ["answer 1"]) : Promise.resolve(["answer 2"]));
      const options = { queryKey: listKey, queryFn };
      const persister = cache.persister(strings);
      await queryClient.fetchQuery<string[]>({ ...options, persister });

      if (next === "fetchCurrent") {
        queryClient.setQueryData(listKey, ["written"]);
        assert.deepEqual(await cache.fetchCurrent(queryClient, options), ["answer 2"]);
      } else {
        void queryClient.resetQueries({ queryKey: listKey });
        assert.deepEqual(await queryClient.fetchQuery<string[]>({ ...options, persister }), ["answer 2"]);
      }
      await later(settle);

      assert.deepEqual(queryClient.getQueryData(listKey), ["answer 2"]);
      assert.equal(calls, 2);
    });
  }

  test("starts no refetch for a client cleared right after the stored result", async () => {
    const { cache } = await storedList();
    const { queryFn } = answers();
    const landed: unknown[] = [];
    const queryClient = new QueryClient({ queryCache: new QueryCache({ onSuccess: (data) => void landed.push(data) }) });
    await queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: cache.persister(strings) });

    queryClient.clear();
    await later(settle);

    assert.deepEqual(landed, [["stored"]]);
  });

  test("sends a new request when the one behind the stored result failed at once", async () => {
    const { cache, queryClient } = await storedList();
    let calls = 0;
    const queryFn = () => (++calls === 1 ? Promise.reject(new Error("offline")) : Promise.resolve(["answer"]));
    const options = { queryKey: listKey, queryFn, persister: cache.persister(strings) };
    assert.deepEqual(await queryClient.fetchQuery<string[]>(options), ["stored"]);

    await assert.rejects(queryClient.fetchQuery<string[]>(options), new Error("offline"));
    assert.deepEqual(await queryClient.fetchQuery<string[]>(options), ["answer"]);
  });

  test("replaces a stored result that structuralSharing copies", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn, calls } = answers();
    const options = { queryKey: listKey, queryFn, staleTime: 60_000, structuralSharing: (_: unknown, next: unknown) => structuredClone(next) };
    const { latest } = observe(queryClient, { ...options, persister: cache.persister(strings) });
    await waitFor(() => assert.deepEqual(latest().data, ["stored"]));

    assert.deepEqual(await cache.fetchCurrent(queryClient, options), ["answer 1"]);
    assert.deepEqual(latest().data, ["answer 1"]);
    assert.equal(calls(), 1);
  });

  test("stores a result whose scope was set again to the same owner", async () => {
    const { cache } = setup();
    cache.scope(scope);
    const slow = deferred<string[]>();
    const request = client().fetchQuery<string[]>({ queryKey: listKey, queryFn: () => slow.promise, persister: cache.persister(strings) });

    cache.scope(undefined);
    cache.scope({ ...scope });
    slow.resolve(["checkout"]);
    await request;

    await waitFor(async () => assert.deepEqual(await cache.get(listKey, strings), ["checkout"]));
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
      assert.equal(await cache.get(listKey, strings), undefined);
    });
  }

  test("forgets a result after maxAgeMs", async () => {
    const { cache } = setup({ maxAgeMs: DAY_MS });
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    const now = Date.now();
    mock.timers.enable({ apis: ["Date"], now });

    mock.timers.setTime(now + DAY_MS - 1000);
    assert.deepEqual(await cache.get(listKey, strings), ["checkout"]);
    mock.timers.setTime(now + DAY_MS + 1000);
    assert.equal(await cache.get(listKey, strings), undefined);
  });

  test("coalesces concurrent reads into one readonly transaction", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await Promise.all([cache.set(["a"], ["1"]), cache.set(["b"], ["2"]), cache.set(["c"], ["3"])]);
    await cache.get(["a"], strings);
    let readTxs = 0;
    const transaction = IDBDatabase.prototype.transaction;
    mock.method(IDBDatabase.prototype, "transaction", function (this: IDBDatabase, stores: string | string[], mode?: IDBTransactionMode, options?: IDBTransactionOptions) {
      if (Array.isArray(stores) && stores.includes("r") && (!mode || mode === "readonly")) readTxs++;
      return transaction.call(this, stores, mode, options);
    });

    const got = await Promise.all([cache.get(["a"], strings), cache.get(["b"], strings), cache.get(["c"], strings)]);

    assert.deepEqual(got, [["1"], ["2"], ["3"]]);
    assert.equal(readTxs, 1);
  });

  test("does not require crypto.subtle and skips redundant work when scope is set to the same values", async () => {
    const { cache, name } = setup();
    cache.scope(scope);
    const before = local(`${name}.pages`);
    assert.ok(before);

    cache.scope({ version: scope.version, owner: [...scope.owner] });
    await cache.set(listKey, ["checkout"]);

    assert.equal(local(`${name}.pages`), before);
    assert.deepEqual(await cache.get(listKey, strings), ["checkout"]);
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
    await waitFor(async () => assert.deepEqual(await cache.get(listKey, strings), ["checkout"]));
  });

  test("stores what it fetched when the scope ends right after", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["deleted-dashboard"]);

    await cache.fetchCurrent(client(), { queryKey: listKey, queryFn: async () => ["checkout"] });
    cache.scope(undefined);
    await settle();

    cache.scope(scope);
    assert.deepEqual(await cache.get(listKey, strings), ["checkout"]);
  });

  test("waits for the request of a first fetch that shows the stored result", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn, calls } = answers();

    const first = queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: cache.persister(strings) });
    const current = await cache.fetchCurrent(queryClient, { queryKey: listKey, queryFn });

    assert.deepEqual(current, ["answer 1"]);
    assert.deepEqual(queryClient.getQueryData(listKey), ["answer 1"]);
    assert.deepEqual(await first, ["stored"]);
    await settle();
    assert.equal(calls(), 1);
  });

  for (const staleTime of [60_000, "static"] as const) {
    test(`waits for the refetch of a stored result, with staleTime ${staleTime}`, async () => {
      const { cache, queryClient } = await storedList();
      const { queryFn, calls } = answers();
      const options = { queryKey: listKey, queryFn, staleTime };
      await queryClient.fetchQuery<string[]>({ ...options, persister: cache.persister(strings) });
      await settle();

      assert.deepEqual(await cache.fetchCurrent(queryClient, options), ["answer 1"]);
      assert.deepEqual(await cache.fetchCurrent(queryClient, options), ["answer 1"]);
      assert.equal(calls(), 1);
    });
  }

  test("takes the running request right after a loader got the stored result", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn, calls } = answers();

    assert.deepEqual(await queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: cache.persister(strings) }), ["stored"]);
    assert.deepEqual(await cache.fetchCurrent(queryClient, { queryKey: listKey, queryFn }), ["answer 1"]);

    await settle();
    assert.equal(calls(), 1);
  });

  test("gets the retry of a request that failed behind a stored result", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn, calls } = answers({ failures: 1 });
    observe(queryClient, { queryKey: listKey, queryFn, retry: 1, retryDelay: 0, persister: cache.persister(strings) });

    assert.deepEqual(await cache.fetchCurrent(queryClient, { queryKey: listKey, queryFn }), ["answer 2"]);
    assert.equal(calls(), 2);
  });

  test("rejects when the request behind a stored result fails", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn } = answers({ failures: 1 });
    void queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: cache.persister(strings) });

    await assert.rejects(cache.fetchCurrent(queryClient, { queryKey: listKey, queryFn }), new Error("offline"));
  });

  test("never returns the stored result when the app cancels the refetch and writes the query at once", async () => {
    for (let ticks = 0; ticks < 12; ticks++) {
      const { cache, queryClient } = await storedList();
      const { queryFn } = answers();
      const options = { queryKey: listKey, queryFn };
      await queryClient.fetchQuery<string[]>({ ...options, persister: cache.persister(strings) });

      const current = cache.fetchCurrent(queryClient, options).catch((error: unknown) => error);
      void queryClient.cancelQueries({ queryKey: listKey });
      for (let i = 0; i < ticks; i++) await undefined;
      queryClient.setQueryData(listKey, ["written"]);

      const got = await current;
      if (!(got instanceof CancelledError)) assert.deepEqual(got, ["written"], `write ${ticks} microtasks after the cancel`);
      assert.deepEqual(queryClient.getQueryData(listKey), ["written"]);
    }
  });

  test("returns an answer that is the same value as the stored result", async () => {
    const { cache } = setup();
    cache.scope(scope);
    const nothing = z.null();
    const options = { queryKey: listKey, queryFn: () => later(() => null) };
    await client().fetchQuery({ ...options, persister: cache.persister(nothing) });
    await waitFor(async () => assert.equal(await cache.get(listKey, nothing), null));
    await settle();
    const queryClient = client();
    assert.equal(await queryClient.fetchQuery({ ...options, persister: cache.persister(nothing) }), null);

    assert.equal(await cache.fetchCurrent(queryClient, { ...options, staleTime: Infinity }), null);
  });

  test("rejects when a refetch that it started right after the stored result is cancelled later", async () => {
    const { cache, name, queryClient } = await storedList();
    await age(name, DAY_MS);
    const { queryFn } = answers();
    const options = { queryKey: listKey, queryFn, staleTime: Infinity };
    await queryClient.fetchQuery<string[]>({ ...options, persister: cache.persister(strings) });

    const rejected = assert.rejects(cache.fetchCurrent(queryClient, options), CancelledError);
    await settle();
    await queryClient.cancelQueries({ queryKey: listKey });
    await rejected;

    assert.deepEqual(await cache.fetchCurrent(queryClient, options), ["answer 2"]);
  });

  test("returns an answer equal to the stored result, and sends one request", async () => {
    const { cache, queryClient } = await storedList();
    let calls = 0;
    const options = { queryKey: listKey, queryFn: () => (calls++, later(() => ["stored"])), staleTime: Infinity };
    await queryClient.fetchQuery<string[]>({ ...options, persister: cache.persister(strings) });

    assert.deepEqual(await cache.fetchCurrent(queryClient, options), ["stored"]);
    assert.deepEqual(await cache.fetchCurrent(queryClient, options), ["stored"]);
    assert.equal(calls, 1);
  });

  test("waits for the refetch when it starts just before the query holds the stored result", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn, calls } = answers();
    const persister = cache.persister(strings);
    const current = new Promise<string[]>((resolve) => {
      const wrapped: typeof persister = async (...args) => {
        const data = await persister(...args);
        queueMicrotask(() => resolve(cache.fetchCurrent(queryClient, { queryKey: listKey, queryFn })));
        return data;
      };
      void queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: wrapped });
    });

    assert.deepEqual(await current, ["answer 1"]);
    assert.equal(calls(), 1);
  });

  test("sends one request after a first fetch that was cancelled while it read the stored result", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn } = answers();
    const cancelled = queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: cache.persister(strings) }).catch(() => {});
    await queryClient.cancelQueries({ queryKey: listKey });
    await cancelled;

    assert.deepEqual(await cache.fetchCurrent(queryClient, { queryKey: listKey, queryFn }), ["answer 2"]);
  });

  test("fetches when an optimistic update replaces the stored result of the first fetch", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn } = answers();
    const first = queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: cache.persister(strings) });

    const current = cache.fetchCurrent(queryClient, { queryKey: listKey, queryFn });
    await first;
    void queryClient.cancelQueries({ queryKey: listKey });
    queryClient.setQueryData(listKey, ["optimistic"]);

    assert.deepEqual(await current, ["answer 2"]);
  });

  test("returns an answer that is invalidated as it lands", async () => {
    const { cache } = await storedList();
    const queryClient: QueryClient = new QueryClient({
      queryCache: new QueryCache({ onSuccess: () => void queryClient.invalidateQueries({ refetchType: "none" }) }),
    });
    const { queryFn } = answers();
    const options = { queryKey: listKey, queryFn };

    assert.deepEqual(await cache.fetchCurrent(queryClient, options), ["answer 1"]);
    assert.deepEqual(await cache.fetchCurrent(queryClient, options), ["answer 2"]);
  });

  test("returns the answer to a query that was reset after it showed a stored result", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn } = answers();
    await queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: cache.persister(strings) });
    await later(settle);
    await queryClient.resetQueries({ queryKey: listKey });

    assert.deepEqual(await cache.fetchCurrent(queryClient, { queryKey: listKey, queryFn }), ["answer 2"]);
  });

  for (const [clock, elapsed] of [["stands still", 0], ["went back", -60_000]] as const) {
    test(`returns the answer when the clock ${clock} after the result was stored`, async () => {
      const { cache, name, queryClient } = await storedList();
      const { queryFn } = answers();
      const options = { queryKey: listKey, queryFn };
      const [storedAt = 0] = await storedTimes(name);
      mock.timers.enable({ apis: ["Date"], now: storedAt + elapsed });
      await queryClient.fetchQuery<string[]>({ ...options, persister: cache.persister(strings) });

      assert.deepEqual(await cache.fetchCurrent(queryClient, options), ["answer 1"]);
    });
  }

  test("rejects when the refetch of a stored result is cancelled", async () => {
    const { cache, queryClient } = await storedList();
    const { queryFn } = answers();
    await queryClient.fetchQuery<string[]>({ queryKey: listKey, queryFn, persister: cache.persister(strings) });

    const rejected = assert.rejects(cache.fetchCurrent(queryClient, { queryKey: listKey, queryFn }), CancelledError);
    await settle();
    await queryClient.cancelQueries({ queryKey: listKey });

    await rejected;
    assert.deepEqual(queryClient.getQueryData(listKey), ["stored"]);
  });
});

/** An `indexedDB.open` whose request fails, or never answers. */
function brokenOpen(how: "fails" | "hangs") {
  mock.method(indexedDB, "open", () => {
    const opening: { error: unknown; onerror?: () => void } = { error: new DOMException("blocked", "InvalidStateError") };
    if (how === "fails") setTimeout(() => opening.onerror?.(), 0);
    return opening as never;
  });
}

describe("a store that fails", () => {
  test("leaves the query working when the store fails to open", async () => {
    brokenOpen("fails");
    const { cache } = setup();
    cache.scope(scope);

    const { latest } = observe(client(), { queryKey: listKey, queryFn: async () => ["api"], persister: cache.persister(strings) });

    await waitFor(() => assert.deepEqual(latest().data, ["api"]));
    await cache.clear();
  });

  test("sends the request without waiting for a store that never answers", async () => {
    brokenOpen("hangs");
    const { cache } = setup();
    cache.scope(scope);
    let calls = 0;

    const { latest } = observe(client(), { queryKey: listKey, queryFn: async () => (calls++, ["api"]), persister: cache.persister(strings) });

    await settle();
    assert.equal(calls, 1);
    await waitFor(() => assert.deepEqual(latest().data, ["api"]), 200);
  });

  test("lets the query and clear finish after timeoutMs when the store never answers", async () => {
    brokenOpen("hangs");
    const { cache } = setup({ timeoutMs: 100 });
    cache.scope(scope);

    const result = await client().fetchQuery<string[]>({ queryKey: listKey, queryFn: async () => ["api"], persister: cache.persister(strings) });

    assert.deepEqual(result, ["api"]);
    await cache.clear();
  });

  test("stores a result whose write takes longer than timeoutMs, without waiting for it", async () => {
    slowOpen(400);
    const { cache } = setup({ timeoutMs: 20 });
    cache.scope(scope);

    await cache.set(listKey, ["checkout"]);
    assert.equal(await cache.get(listKey, strings), undefined);

    await waitFor(async () => assert.deepEqual(await cache.get(listKey, strings), ["checkout"]));
  });
});

describe("the first scope of a page", () => {
  test("removes what any owner stored past maxAgeMs or with another version", async () => {
    const earlier = setup();
    earlier.cache.scope({ ...scope, owner: ["user-1", "org-left"] });
    await visit(earlier.cache, ["left"]);
    earlier.cache.scope({ ...scope, version: "build-0" });
    await visit(earlier.cache, ["old-build"]);
    earlier.cache.scope(undefined);
    const now = Date.now();
    mock.timers.enable({ apis: ["Date"], now: now + 7 * DAY_MS + 1000 });

    // The next page load.
    const { cache, keys } = setup({ name: await reloaded(earlier.name) });
    cache.scope(scope);
    await visit(cache, ["current"]);

    await waitFor(async () => assert.equal((await keys()).length, 1));
    assert.deepEqual(await cache.get(listKey, strings), ["current"]);
  });

  test("keeps the newest maxResults results of every owner and deletes the older ones", async () => {
    const earlier = setup();
    const start = Date.now();
    mock.timers.enable({ apis: ["Date"], now: start });
    for (const [i, owner] of ["a", "b", "c", "d"].entries()) {
      mock.timers.setTime(start + i * 1000);
      earlier.cache.scope({ ...scope, owner: [owner] });
      await visit(earlier.cache, [owner], ["page", owner]);
    }

    const { cache, keys } = setup({ name: await reloaded(earlier.name), maxResults: 2 });
    cache.scope(scope);

    await waitFor(async () => assert.equal((await keys()).length, 2));
    for (const [owner, kept] of [["a", false], ["b", false], ["c", true], ["d", true]] as const) {
      cache.scope({ ...scope, owner: [owner] });
      assert.equal((await cache.get(["page", owner], strings)) !== undefined, kept);
    }
  });

  test("drops versions sorting both below and above the current version while keeping every owner of the current one", async () => {
    const earlier = setup();
    for (const version of ["v-0", "v-1", "v-2", "v-2 ", "v-20", 'v-2","x', "v-3"]) {
      earlier.cache.scope({ version, owner: ["user-1"] });
      await visit(earlier.cache, [version], ["ver", version]);
    }
    earlier.cache.scope({ version: "v-2", owner: ["user-2"] });
    await visit(earlier.cache, ["v-2-user-2"], ["ver", "v-2-other"]);

    const { cache, keys } = setup({ name: await reloaded(earlier.name) });
    cache.scope({ version: "v-2", owner: ["user-1"] });

    await waitFor(async () => assert.equal((await keys()).length, 2));
    assert.deepEqual(await cache.get(["ver", "v-2"], strings), ["v-2"]);
    cache.scope({ version: "v-2", owner: ["user-2"] });
    assert.deepEqual(await cache.get(["ver", "v-2-other"], strings), ["v-2-user-2"]);
  });
});

describe("a query without a scope", () => {
  test("does not read a stored result", async () => {
    const { cache } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    cache.scope(undefined);

    const { shown, latest } = observe(client(), { queryKey: listKey, queryFn: async () => ["api"], persister: cache.persister(strings) });

    await waitFor(() => assert.deepEqual(latest().data, ["api"]));
    assert.ok(!shown.some((data) => data?.[0] === "checkout"));
    cache.scope(scope);
    assert.deepEqual(await cache.get(listKey, strings), ["checkout"]);
  });

  test("does not store its result", async () => {
    const { cache } = setup();

    await client().fetchQuery<string[]>({ queryKey: listKey, queryFn: () => ["from-nowhere"], persister: cache.persister(strings) });
    await settle();

    cache.scope(scope);
    assert.equal(await cache.get(listKey, strings), undefined);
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
    assert.equal(await cache.get(listKey, strings), undefined);
    cache.scope(other);
    assert.equal(await cache.get(listKey, strings), undefined);
  });

  test("stops a request still in flight from storing its result", async () => {
    const { cache } = setup();
    cache.scope(scope);
    const slow = deferred<string[]>();
    const request = client().fetchQuery<string[]>({ queryKey: listKey, queryFn: () => slow.promise, persister: cache.persister(strings) });

    await cache.clear();
    slow.resolve(["checkout"]);
    await request;
    await settle();

    cache.scope(scope);
    assert.equal(await cache.get(listKey, strings), undefined);
  });

  test("removes a result whose write was queued when it started", async () => {
    const { cache, keys } = setup();
    cache.scope(scope);
    const write = cache.set(listKey, ["checkout"]);

    const cleared = cache.clear();
    await Promise.all([write, cleared]);
    await settle();

    assert.deepEqual(await keys(), []);
  });

  test("drops a write that still waits for the tab to be idle once the store is empty", async () => {
    const { cache, keys } = setup();
    cache.scope(scope);
    await cache.set(["other"], ["checkout"]);
    const idle = deferred<undefined>();
    Object.assign(globalThis, { requestIdleCallback: (callback: () => void) => void idle.promise.then(callback) });
    onCleanup(() => Reflect.deleteProperty(globalThis, "requestIdleCallback"));
    const write = cache.set(listKey, ["checkout"]);

    await cache.clear();
    idle.resolve(undefined);
    await write;

    assert.deepEqual(await keys(), []);
  });

  test("removes the owner and the page lists from localStorage", async () => {
    const { cache, name } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    await waitFor(() => assert.ok(local(`${name}.pages`)?.includes("dashboards")));

    await cache.clear();

    assert.equal(local(`${name}.pages`), null);
  });

  test("in another tab turns this tab's persister off and empties the store", async () => {
    const { cache, name } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    const otherTab = setup({ name });

    await otherTab.cache.clear();

    await waitFor(async () => assert.equal(await cache.get(listKey, strings), undefined));
    cache.scope(scope);
    await waitFor(async () => assert.equal(await cache.get(listKey, strings), undefined));
  });
});

describe("the epoch", () => {
  test("drops a write from a tab that read an older epoch", async () => {
    const { cache, keys, name } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    const before = await storedEpoch(name);

    // Another tab signs out. This tab never hears of it.
    await wipeAsAnotherTab(name);
    await cache.set(listKey, ["from-the-old-session"]);
    await client().fetchQuery<string[]>({ queryKey: ["other"], queryFn: () => ["fetched"], persister: cache.persister(strings) });
    await settle();

    assert.notEqual(await storedEpoch(name), before);
    assert.deepEqual(await keys(), []);
  });

  test("lets this tab write again once another tab's sign-out reaches it", async () => {
    const { cache, name } = setup();
    cache.scope(scope);
    await visit(cache, ["checkout"]);
    await wipeAsAnotherTab(name);
    const announce = new BroadcastChannel(`opfs-lsm-tanstack-query:${name}`);
    onCleanup(() => announce.close());

    announce.postMessage("clear");
    await settle();
    cache.scope(scope);
    await cache.set(listKey, ["signed-in-again"]);

    assert.deepEqual(await cache.get(listKey, strings), ["signed-in-again"]);
  });
});

describe("a result refetched unchanged", () => {
  /** The puts a page makes into each store after `install`. */
  function spyOnPuts() {
    const puts: string[] = [];
    const put = IDBObjectStore.prototype.put;
    mock.method(IDBObjectStore.prototype, "put", function (this: IDBObjectStore, ...args: Parameters<typeof put>) {
      puts.push(this.name);
      return put.apply(this, args);
    });
    return puts;
  }

  async function nextLoad(answer: string[]) {
    const first = setup();
    first.cache.scope(scope);
    const start = Date.now();
    mock.timers.enable({ apis: ["Date"], now: start });
    await visit(first.cache, ["checkout", "web"]);
    const next = setup({ name: await reloaded(first.name) });
    next.cache.scope(scope);
    mock.timers.setTime(start + 5000);
    const puts = spyOnPuts();
    const { latest } = observe(client(), { queryKey: listKey, queryFn: () => later(() => answer), persister: next.cache.persister(strings) });
    await waitFor(() => assert.deepEqual(latest().data, answer));
    return { ...next, puts, start };
  }

  test("moves storedAt and does not rewrite the result", async () => {
    const { puts, name, start, cache } = await nextLoad(["checkout", "web"]);
    await waitFor(async () => assert.deepEqual(await storedTimes(name), [start + 5000]));

    assert.deepEqual(puts, ["t"]);
    assert.deepEqual(await cache.get(listKey, strings), ["checkout", "web"]);
  });

  test("rewrites the result and its storedAt when the refetch changed it", async () => {
    const { puts, name, start, cache } = await nextLoad(["checkout", "api"]);
    await waitFor(async () => assert.deepEqual(await storedTimes(name), [start + 5000]));

    assert.deepEqual([...puts].sort(), ["r", "t"]);
    assert.deepEqual(await cache.get(listKey, strings), ["checkout", "api"]);
  });

  test("stores a result whole when the tab did not read it first", async () => {
    const { puts, cache } = await nextLoad(["checkout", "web"]);
    await waitFor(() => assert.deepEqual(puts, ["t"]));

    await cache.set(listKey, ["checkout", "web"]);

    assert.deepEqual(puts, ["t", "r", "t"]);
  });

  test("stores the answer whole when the request before it failed, which deleted the result", async () => {
    const { cache, name, queryClient } = await storedList();
    let calls = 0;
    const queryFn = () => (++calls === 1 ? Promise.reject(new Error("offline")) : Promise.resolve(["stored"]));
    const options = { queryKey: listKey, queryFn, persister: cache.persister(strings) };
    assert.deepEqual(await queryClient.fetchQuery<string[]>(options), ["stored"]);
    await waitFor(async () => assert.deepEqual(await storedTimes(name), []));

    await waitFor(async () => assert.deepEqual(await queryClient.fetchQuery<string[]>(options), ["stored"]));

    await waitFor(async () => assert.deepEqual(await cache.get(listKey, strings), ["stored"]));
  });

  test("stores the answer whole when another tab stored another result since this one was read", async () => {
    const first = setup();
    first.cache.scope(scope);
    const start = Date.now();
    mock.timers.enable({ apis: ["Date"], now: start });
    await visit(first.cache, ["checkout"]);
    const tab = setup({ name: await reloaded(first.name) });
    tab.cache.scope(scope);
    const answer = deferred<string[]>();
    const { latest } = observe(client(), { queryKey: listKey, queryFn: () => answer.promise, persister: tab.cache.persister(strings) });
    await waitFor(() => assert.deepEqual(latest().data, ["checkout"]));
    const otherTab = setup({ name: tab.name });
    otherTab.cache.scope(scope);
    mock.timers.setTime(start + 1000);
    await otherTab.cache.set(listKey, ["api"]);

    mock.timers.setTime(start + 5000);
    answer.resolve(["checkout"]);

    await waitFor(async () => assert.deepEqual(await storedTimes(tab.name), [start + 5000]));
    assert.deepEqual(await tab.cache.get(listKey, strings), ["checkout"]);
  });
});
