// The kv persister of #577 (90c0d46e), kept as measured: @opfs-lsm/tanstack-query now stores in IndexedDB.
import type { Db } from "@opfs-lsm/kv";
import {
  hashKey,
  notifyManager,
  type FetchQueryOptions,
  type Query,
  type QueryClient,
  type QueryFunction,
  type QueryFunctionContext,
  type QueryKey,
} from "@tanstack/query-core";

type Depth = [never, 0, 1, 2, 3, 4, 5, 6, 7];

/**
 * What a persisted query may return: what JSON gives back as it was. A Date,
 * Map, Set or class instance would come back as something else. Checked to
 * eight levels deep, past which a recursive type passes.
 */
export type JsonSafe<T, D extends number = 8> = [D] extends [never]
  ? T
  : {
      [K in keyof T]: T[K] extends
        | Date
        | Map<unknown, unknown>
        | Set<unknown>
        | bigint
        | symbol
        | ((...args: never[]) => unknown)
        ? never
        : JsonSafe<T[K], Depth[D]>;
    };

/** Whose results the persister reads and writes. */
export type QueryPersisterScope = {
  /** Your app's build or data version. Results of every other version are dropped. */
  version: string;
  /** Who the results belong to, such as a user and an organization. */
  owner: readonly string[];
};

export type QueryPersisterOptions = {
  /** The kv database name. Every tab that uses it shares the stored results. */
  name: string;
  /** How long a stored result is shown. Default 7 days. */
  maxAgeMs?: number;
  /** A read or write that takes longer counts as nothing stored, or is dropped. Default 1000. */
  timeoutMs?: number;
  /** Opens the database. Default `openDb({ name })`, imported on first use. */
  openDb?: () => Promise<Db>;
};

/** A `persister` for a query that returns `T`. */
export type Persister = <T extends JsonSafe<T>, TQueryKey extends QueryKey, TPageParam>(
  queryFn: QueryFunction<T, TQueryKey, TPageParam>,
  context: QueryFunctionContext<TQueryKey>,
  query: Query,
) => Promise<T>;

export type QueryPersister = {
  /** The `persister` option of a query that starts from its stored result. */
  persister: Persister;
  /** `persister`, with the result stored under `key` instead of the query key. */
  persisterAs(key: QueryKey): Persister;
  /** `queryClient.fetchQuery` that never returns a stored result, and stores what it fetches. */
  fetchCurrent<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
    queryClient: QueryClient,
    options: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
  ): Promise<TData>;
  /** Sets whose results are read and written. Undefined turns the persister off. */
  scope(scope: QueryPersisterScope | undefined): void;
  /** Deletes every stored result and turns the persister off in every tab. */
  clear(): Promise<void>;
  /** The result stored under `key` for the current scope. */
  get(key: QueryKey): Promise<unknown>;
  /** Stores `data` under `key` for the current scope. */
  set(key: QueryKey, data: unknown): Promise<void>;
};

type Stored = { storedAt: number; data: unknown };
type Scope = { prefix: string; generation: number };
type Run<T, TQueryKey extends QueryKey> = (context: QueryFunctionContext<TQueryKey>) => T | Promise<T>;

const DAY_MS = 24 * 60 * 60 * 1000;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
const enc = (text: string) => encoder.encode(text);
const parse = (bytes: Uint8Array): Stored => JSON.parse(decoder.decode(bytes));
const clearAll = (db: Db) => db.batch((tx) => tx.deleteRange({}));

// A query key can hold a whole SQL query, over kv's 8 KiB key limit.
async function digest(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", enc(text)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// TanStack hands a persister the context it built for this queryFn.
// oxlint-disable-next-line typescript/consistent-type-assertions -- see above
const asRun = <T, K extends QueryKey, P>(queryFn: QueryFunction<T, K, P>) => queryFn as Run<T, K>;

/**
 * Keeps the last result of a query in an @opfs-lsm/kv database, so the next
 * visit shows it while the query fetches the current one.
 */
export function createQueryPersister(options: QueryPersisterOptions): QueryPersister {
  const { name, maxAgeMs = 7 * DAY_MS, timeoutMs = 1000 } = options;
  const openDb = options.openDb ?? (async () => (await import("@opfs-lsm/kv")).openDb({ name }));

  let opened: Promise<Db> | undefined;
  const store = () =>
    (opened ??= openDb().then((db) => {
      db.onStorageFull(async () => {
        if ((await db.count({ limit: 1 })) > 0) await clearAll(db);
      });
      return db;
    }));

  // A store that fails or never answers reads as nothing stored and drops the write.
  async function safely<T>(operation: (db: Db) => Promise<T>, fallback: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        store().then(operation),
        new Promise<T>((resolve) => (timer = setTimeout(() => resolve(fallback), timeoutMs))),
      ]);
    } catch {
      return fallback;
    } finally {
      clearTimeout(timer);
    }
  }

  let active: Scope | undefined;
  // A request stores its result only while its scope's generation is current.
  let generation = 0;
  let swept = false;
  let channel: BroadcastChannel | undefined;

  const keyOf = async (scope: Scope, slot: string) => enc(scope.prefix + (await digest(slot)));
  const fresh = (stored: Stored) => Date.now() - stored.storedAt <= maxAgeMs;

  async function read(scope: Scope, slot: string): Promise<Stored | undefined> {
    const key = await keyOf(scope, slot);
    const bytes = await safely((db) => db.get(key), undefined);
    const stored = bytes && parse(bytes);
    return stored && fresh(stored) ? stored : undefined;
  }

  async function keep(scope: Scope, slot: string, data: unknown): Promise<void> {
    const key = await keyOf(scope, slot);
    if (scope.generation !== generation) return;
    const stored: Stored = { storedAt: Date.now(), data };
    await safely((db) => db.put(key, enc(JSON.stringify(stored))), 0);
  }

  async function forget(scope: Scope, slot: string): Promise<void> {
    const key = await keyOf(scope, slot);
    await safely((db) => db.delete(key), 0);
  }

  // Drops other versions and this version's expired results, once per page load.
  function sweep(version: string) {
    void safely(async (db) => {
      const start = enc(`${version}\0`);
      const end = enc(`${version}\u0001`);
      const expired: Uint8Array[] = [];
      for await (const { key, value } of db.range({ start, endExclusive: end })) {
        if (!fresh(parse(value))) expired.push(key);
      }
      await db.batch((tx) => {
        tx.deleteRange({ endExclusive: start });
        tx.deleteRange({ start: end });
        for (const key of expired) tx.delete(key);
      });
    }, undefined);
  }

  // Ends the scope and stops every running request from storing its result.
  function end() {
    active = undefined;
    generation++;
  }

  function listen() {
    if (channel || typeof BroadcastChannel === "undefined") return;
    channel = new BroadcastChannel(`opfs-lsm-tanstack-query:${name}`);
    channel.onmessage = () => {
      end();
      void safely(clearAll, undefined);
    };
  }

  // Requests in start order, and per query the last one that answered: an
  // answer to an older request than that one is out of date.
  let requests = 0;
  const lastAnswered = new WeakMap<Query, number>();
  const isLatest = (query: Query, request: number) => {
    if (request < (lastAnswered.get(query) ?? 0)) return false;
    lastAnswered.set(query, request);
    return true;
  };

  async function fetchAndKeep<T, K extends QueryKey>(
    slot: string,
    run: Run<T, K>,
    context: QueryFunctionContext<K>,
    query: Query,
    scope: Scope,
  ): Promise<T> {
    const request = ++requests;
    let data: T;
    try {
      data = await run(context);
    } catch (error) {
      if (!context.signal.aborted && isLatest(query, request)) void forget(scope, slot);
      throw error;
    }
    if (isLatest(query, request)) void keep(scope, slot, data);
    return data;
  }

  // The refetch a restore starts, picked up when TanStack calls the persister again.
  const started = new WeakMap<Query, Promise<unknown>>();

  async function persistUnder<T, K extends QueryKey>(
    slot: string,
    run: Run<T, K>,
    context: QueryFunctionContext<K>,
    query: Query,
  ): Promise<T> {
    const scope = active;
    if (!scope) return run(context);
    const pending = started.get(query);
    if (pending) {
      started.delete(query);
      // oxlint-disable-next-line typescript/consistent-type-assertions -- started by this query's own fetch
      return pending as Promise<T>;
    }
    const request = fetchAndKeep(slot, run, context, query, scope);
    if (query.state.data !== undefined) return request;
    // Only an answer beats the stored result. A failure waits for it, so the
    // page shows the stored result next to the error.
    const answered = request.then(
      () => undefined,
      () => new Promise<undefined>(() => {}),
    );
    const stored = await Promise.race([read(scope, slot), answered]);
    if (!stored) return request;
    request.catch(() => {});
    started.set(query, request);
    // After the stored result is on the query: its update time is when it was
    // stored, and the query fetches the current one whatever its staleTime.
    notifyManager.schedule(() => {
      query.setState({ dataUpdatedAt: stored.storedAt });
      query.fetch().catch(() => {});
    });
    // oxlint-disable-next-line typescript/consistent-type-assertions -- stored by a query with this key
    return stored.data as T;
  }

  const persisterFor =
    (slotOf: (query: Query) => string): Persister =>
    (queryFn, context, query) =>
      persistUnder(slotOf(query), asRun(queryFn), context, query);

  // fetchCurrent's persister: never starts from the stored result.
  const persistFetched = async <T, K extends QueryKey, P>(
    queryFn: QueryFunction<T, K, P>,
    context: QueryFunctionContext<K>,
    query: Query,
  ): Promise<T> => {
    const run = asRun(queryFn);
    return active ? fetchAndKeep(query.queryHash, run, context, query, active) : run(context);
  };

  return {
    persister: persisterFor((query) => query.queryHash),

    persisterAs(key) {
      const slot = hashKey(key);
      return persisterFor(() => slot);
    },

    fetchCurrent: <TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
      queryClient: QueryClient,
      fetchOptions: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
    ) =>
      queryClient.fetchQuery<TQueryFnData, TError, TData, TQueryKey>({
        ...fetchOptions,
        persister: persistFetched,
      }),

    scope(scope) {
      // Server module state is shared by every request.
      if (typeof window === "undefined") return;
      listen();
      if (!scope) {
        active = undefined;
        return;
      }
      active = { prefix: [scope.version, ...scope.owner, ""].join("\0"), generation };
      if (!swept) {
        swept = true;
        sweep(scope.version);
      }
    },

    async clear() {
      end();
      if (typeof window === "undefined") return;
      listen();
      channel?.postMessage("clear");
      await safely(clearAll, undefined);
    },

    get: async (key) => active && (await read(active, hashKey(key)))?.data,

    async set(key, data) {
      if (active) await keep(active, hashKey(key), data);
    },
  };
}
