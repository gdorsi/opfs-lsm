import type { StandardSchemaV1 } from "@standard-schema/spec";
import {
  CancelledError,
  hashKey,
  type FetchQueryOptions,
  type Query,
  type QueryClient,
  type QueryFunction,
  type QueryFunctionContext,
  type QueryKey,
} from "@tanstack/query-core";
import {
  decode,
  dirKey,
  fresh,
  known,
  knownKey,
  open,
  pagesKey,
  preloaded,
  read,
  readEpoch,
  readLocal,
  readPages,
  writeLocal,
  type Conn,
  type QueryStore,
} from "./store.js";
import { apply, discard as discardStored, sweep, wipe, type Change } from "./writes.js";

/** Whose results the persister reads and writes. */
export type QueryPersisterScope = {
  /** Your app's build or data version. Results of every other version are dropped. */
  version: string;
  /** Who the results belong to, such as a user and an organization. */
  owner: readonly string[];
};

export { queryStore, type QueryStore, type QueryStoreOptions } from "./store.js";

export type QueryPersisterOptions = {
  /** A read or write that takes longer counts as nothing stored, or is dropped. Default 1000. */
  timeoutMs?: number;
  /** The most results kept, the oldest deleted first. Default 1,000. */
  maxResults?: number;
};

/** A `persister` for a query that returns `T`. */
export type Persister<T> = <TQueryKey extends QueryKey, TPageParam>(
  queryFn: QueryFunction<T, TQueryKey, TPageParam>,
  context: QueryFunctionContext<TQueryKey>,
  query: Query,
) => Promise<T>;

export type QueryPersister = {
  /**
   * The `persister` option of a query that starts from its stored result. A stored result that `schema` rejects
   * is deleted and counts as nothing stored. The query returns the schema's output.
   */
  persister<S extends StandardSchemaV1>(schema: S): Persister<StandardSchemaV1.InferOutput<S>>;
  /** `persister`, with the result stored under `key` instead of the query key. */
  persisterAs<S extends StandardSchemaV1>(key: QueryKey, schema: S): Persister<StandardSchemaV1.InferOutput<S>>;
  /**
   * `queryClient.fetchQuery` that never returns a stored result, and stores what it fetches. When the query shows a
   * stored or invalidated result, it waits for the refetch, and rejects with a `CancelledError` if that is cancelled.
   */
  fetchCurrent<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
    queryClient: QueryClient,
    options: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
  ): Promise<TData>;
  /** Sets whose results are read and written. Undefined turns the persister off. */
  scope(scope: QueryPersisterScope | undefined): void;
  /** Deletes every stored result and turns the persister off in every tab. */
  clear(): Promise<void>;
  /** The result stored under `key` for the current scope, as `schema` reads it. A result it rejects is deleted. */
  get<S extends StandardSchemaV1>(key: QueryKey, schema: S): Promise<StandardSchemaV1.InferOutput<S> | undefined>;
  /** Stores `data` under `key` for the current scope. */
  set(key: QueryKey, data: unknown): Promise<void>;
};

type Scope = {
  /** `JSON.stringify([version, owner])`: separates versions and owners in IndexedDB and localStorage. */
  id: string;
  generation: number;
};
type Run<T, TQueryKey extends QueryKey> = (context: QueryFunctionContext<TQueryKey>) => T | Promise<T>;
/** Set the moment a request answers, so a stored result read after it is not taken for what the request replaces. */
type Completion = { completed?: boolean };
/** What a request leaves: its data, stored as JSON, with the stored text it read as `before`, or no result. */
type Outcome = { kind: "put"; data: unknown; before?: string | undefined } | { kind: "delete" };
type Job = { generation: number; scope: string; slot: string; at: number; outcome: Outcome };

const NEVER = new Promise<undefined>(() => {});
const PAGES = 50;
const onServer = () => typeof window === "undefined";
const idle = () =>
  new Promise<void>((resolve) =>
    typeof requestIdleCallback === "function" ? requestIdleCallback(() => resolve(), { timeout: 1000 }) : setTimeout(resolve, 0),
  );

/** The change `job` makes in the store. None for data with no JSON text. */
function changeOf({ scope, slot, at, outcome }: Job): Change | undefined {
  if (outcome.kind === "delete") return { kind: "delete", scope, slot };
  try {
    const text = JSON.stringify(outcome.data);
    if (text !== undefined) return { kind: "put", scope, slot, at, text, before: outcome.before };
  } catch {}
  return undefined;
}

// TanStack hands a persister the context it built for this queryFn.

/**
 * Keeps the last result of a query in `store`, the one `preload` and `restore` get,
 * so the next visit shows it while the query fetches the current one.
 */
export function createQueryPersister(store: QueryStore, options: QueryPersisterOptions = {}): QueryPersister {
  const { timeoutMs = 1000, maxResults = 1000 } = options;
  const { name, maxAgeMs } = store;
  const dir = dirKey(name);
  const pages = pagesKey(name);

  // A store that fails or never answers reads as nothing stored and drops the write.
  function safely<T>(operation: (conn: Conn) => Promise<T>): Promise<T | undefined> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    return Promise.race([
      open(name).then(operation),
      new Promise<undefined>((resolve) => (timer = setTimeout(() => resolve(undefined), timeoutMs))),
    ])
      .catch(() => undefined)
      .finally(() => clearTimeout(timer));
  }

  let active: Scope | undefined;
  // A request stores its result only while its scope's generation is current.
  let generation = 0;
  let swept = false;
  let channel: BroadcastChannel | undefined;

  // Page lists: the keys of the `persister` queries read per URL on this page under the scope `listed`, written to
  // localStorage.
  const recorded = new Map<string, Map<string, QueryKey>>();
  const unwritten = new Set<string>();
  let listed: string | undefined;
  let listening = false;

  // Drops the page lists of the scope before. `next` names the new scope.
  function forget(next?: string) {
    listed = next;
    recorded.clear();
    unwritten.clear();
  }

  function adopt(id: string | undefined) {
    if (preloaded.get(name)?.scope !== id) preloaded.delete(name);
    if (readLocal(dir) === id) return;
    writeLocal(dir, id);
    writeLocal(pages, id && JSON.stringify({ scope: id, pages: {} }));
  }

  function flushPages() {
    const scope = active?.id;
    if (unwritten.size === 0 || !scope) return;
    const stored = readPages(name, scope);
    const map = stored.pages;
    const now = Date.now();
    let changed = false;
    for (const url of unwritten) {
      const list = [...recorded.get(url)!.values()];
      const prior = map[url];
      if (prior && Object.values(map).every((page) => page.at <= prior.at) && JSON.stringify(prior.keys) === JSON.stringify(list)) continue;
      map[url] = { at: now, keys: list };
      changed = true;
    }
    unwritten.clear();
    if (!changed) return;
    stored.pages = Object.fromEntries(Object.entries(map).sort((a, b) => b[1].at - a[1].at).slice(0, PAGES));
    writeLocal(pages, JSON.stringify(stored));
  }

  function record(query: Query) {
    if (!active || typeof location === "undefined") return;
    const url = location.pathname + location.search;
    const keys = recorded.get(url) ?? new Map<string, QueryKey>();
    recorded.set(url, keys);
    if (keys.has(query.queryHash)) return;
    keys.set(query.queryHash, query.queryKey);
    unwritten.add(url);
    if (listening || typeof addEventListener !== "function") return;
    listening = true;
    addEventListener("pagehide", flushPages);
    const settled = () => void idle().then(flushPages);
    if (document.readyState === "complete") settled();
    else addEventListener("load", settled, { once: true });
  }

  // Concurrent single-slot reads for the same scope share one readonly transaction in the next microtask.
  const reading = new Map<string, [string[], ReturnType<typeof read>]>();
  function readOne(conn: Conn, scope: string, slot: string) {
    let batch = reading.get(scope);
    if (!batch) {
      const slots: string[] = [];
      batch = [slots, Promise.resolve().then(() => (reading.delete(scope), read(conn, scope, slots)))];
      reading.set(scope, batch);
    }
    const i = batch[0].push(slot) - 1;
    return batch[1].then((hits) => hits[i]);
  }

  /** The stored result of `slot` as `schema` reads it. One that fails the schema is deleted. */
  async function load(scope: Scope, slot: string, schema: StandardSchemaV1, preloadedFirst: boolean) {
    const { id } = scope;
    const early = preloadedFirst ? preloaded.get(name) : undefined;
    const taken = early?.scope === id ? early.hits.get(slot) : undefined;
    if (taken) early?.hits.delete(slot);
    const found = await safely(async (conn) => {
      const hit = taken ? await taken.hit : await readOne(conn, id, slot);
      if (!hit || !fresh(hit.storedAt, maxAgeMs)) return undefined;
      return { hit, decoded: await decode(schema, hit.text) };
    });
    if (!found) return undefined;
    if (!found.decoded) {
      takeKnown(scope, slot);
      discard(scope, slot, found.hit.text);
      return undefined;
    }
    return { ...found.hit, data: found.decoded.data };
  }

  // The changes waiting for the tab to be idle, the latest per result. They land in one transaction, once the one
  // before has ended.
  const waiting = new Map<string, Job>();
  let flush: Promise<void> | undefined;
  let written = Promise.resolve();

  function schedule(job: Job): Promise<void> {
    waiting.set(`${job.scope}\0${job.slot}`, job);
    if (flush) return flush;
    flush = written.then(idle).then(async () => {
      flush = undefined;
      const changes = [...waiting.values()].flatMap((next) => (next.generation === generation ? (changeOf(next) ?? []) : []));
      waiting.clear();
      if (changes.length > 0) await safely((conn) => apply(conn, changes));
    });
    written = flush;
    return flush;
  }

  const takeKnown = (scope: Scope, slot: string) => {
    const key = knownKey(name, scope.id, slot);
    const text = known.get(key);
    known.delete(key);
    return text;
  };

  function change(scope: Scope, slot: string, outcome: Outcome): Promise<void> {
    if (scope.generation !== generation) return Promise.resolve();
    return schedule({ generation, scope: scope.id, slot, at: Date.now(), outcome });
  }

  // Deletes a result that cannot be decoded, unless a request replaced it since it was read.
  function discard(scope: Scope, slot: string, only: string) {
    if (scope.generation !== generation) return;
    void safely((conn) => discardStored(conn, scope.id, slot, only));
  }

  // Ends the scope and stops every running request from storing its result.
  function end() {
    active = undefined;
    generation++;
    forget();
  }

  function listen() {
    if (channel || typeof BroadcastChannel === "undefined") return;
    channel = new BroadcastChannel(`opfs-lsm-tanstack-query:${name}`);
    channel.onmessage = () => {
      end();
      preloaded.delete(name);
      // Another tab wiped the store under a new epoch: writes of this tab's next scope use that one.
      void open(name).then((conn) => (conn.epoch = readEpoch(conn.db)), () => {});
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
    state: Completion = {},
  ): Promise<T> {
    const request = ++requests;
    let data: T;
    try {
      data = await run(context);
    } catch (error) {
      state.completed = true;
      takeKnown(scope, slot);
      if (!context.signal.aborted && isLatest(query, request)) void change(scope, slot, { kind: "delete" });
      throw error;
    }
    state.completed = true;
    const before = takeKnown(scope, slot);
    if (isLatest(query, request)) void change(scope, slot, { kind: "put", data, before });
    return data;
  }

  /**
   * A stored result given to a query, which holds it while its data and update count are these. `landing` settles once
   * the query holds it, or never will, and the count is known from then on. `request` runs behind it for `scope`, until
   * a fetch of the query takes it.
   */
  type Shown = { data: unknown; count?: number; scope: Scope; landing?: Promise<void> | undefined; request?: Promise<unknown> | undefined };
  const shown = new WeakMap<object, Shown>();
  type Held = { state: { data: unknown; dataUpdateCount: number } };
  const holds = ({ state }: Held, { data, count }: Pick<Shown, "data" | "count">) => state.data === data && state.dataUpdateCount === count;
  const shownBy = (query: Held) => {
    const last = shown.get(query);
    return last && holds(query, last) ? last : undefined;
  };
  /**
   * Takes the request behind the stored result for a new fetch of the query, as TanStack joins a running fetch, also
   * when the app wrote over that result. After a reset or in another scope nobody gets it.
   */
  const takeRequest = (query: Held) => {
    const last = shown.get(query);
    const request = query.state.data !== undefined && last?.scope === active ? last?.request : undefined;
    if (last) last.request = undefined;
    return request;
  };

  async function persistUnder<T, K extends QueryKey>(
    slot: string,
    schema: StandardSchemaV1,
    run: Run<T, K>,
    context: QueryFunctionContext<K>,
    query: Query,
  ): Promise<T> {
    const scope = active;
    if (!scope) return run(context);
    const running = takeRequest(query);
    // oxlint-disable-next-line typescript/consistent-type-assertions -- started by this query's own fetch
    if (running) return running as Promise<T>;
    const fetching = query.promise;
    const state: Completion = {};
    const request = fetchAndKeep(slot, run, context, query, scope, state);
    if (query.state.data !== undefined) return request;
    // Only an answer beats the stored result. A failure waits for it, so the
    // page shows the stored result next to the error.
    const answered = request.then(
      () => undefined,
      () => NEVER,
    );
    const stored = await Promise.race([load(scope, slot, schema, true), answered]);
    // A cancelled fetch leaves the query to the fetch after it.
    if (!stored || query.promise !== fetching) return request;
    request.catch(() => {});
    if (!state.completed) known.set(knownKey(name, scope.id, slot), stored.text);
    // TanStack puts the result on the query before this runs. A `structuralSharing` function can put a copy there.
    const landing = Promise.resolve(fetching).then(
      () => {
        given.data = query.state.data;
        given.count = query.state.dataUpdateCount;
        given.landing = undefined;
      },
      // Cancelled.
      () => {
        given.landing = given.request = undefined;
      },
    );
    const given: Shown = { data: stored.data, scope, landing, request };
    shown.set(query, given);
    // Then its update time is when it was stored, and the query fetches the current one whatever its staleTime. Not on
    // notifyManager, whose scheduler can run too soon. Queued now, before a `gcTime` of 0 removes the query.
    setTimeout(async () => {
      await landing;
      const behind = given.request ? query.state.data !== undefined : shownBy(query) === given;
      if (behind && context.client.getQueryCache().get(query.queryHash) === query) {
        query.setState({ dataUpdatedAt: stored.storedAt });
        // An app's own persister can reach this one later in the refetch, which takes the request then.
        await query.fetch().catch(() => {});
      }
      given.request = undefined;
    });
    // oxlint-disable-next-line typescript/consistent-type-assertions -- stored by a query with this key
    return stored.data as T;
  }

  // Only queries stored under their own hash are recorded: preload finds a slot again by hashing the key.
  const persisterFor =
    (slot?: string) =>
    <S extends StandardSchemaV1>(schema: S): Persister<StandardSchemaV1.InferOutput<S>> =>
    (queryFn, context, query) => {
      if (slot === undefined) record(query);
      // oxlint-disable-next-line typescript/consistent-type-assertions -- TanStack hands a persister the context built for this queryFn
      return persistUnder(slot ?? query.queryHash, schema, queryFn as Run<StandardSchemaV1.InferOutput<S>, typeof context.queryKey>, context, query);
    };

  // fetchCurrent's persister: never starts from the stored result.
  const persistFetched = async <T, K extends QueryKey, P>(
    queryFn: QueryFunction<T, K, P>,
    context: QueryFunctionContext<K>,
    query: Query,
  ): Promise<T> => {
    // oxlint-disable-next-line typescript/consistent-type-assertions -- TanStack hands a persister the context built for this queryFn
    const run = queryFn as Run<T, K>;
    takeRequest(query);
    return active ? fetchAndKeep(query.queryHash, run, context, query, active) : run(context);
  };

  async function fetchCurrent<TQueryFnData, TError, TData, TQueryKey extends QueryKey>(
    queryClient: QueryClient,
    fetchOptions: FetchQueryOptions<TQueryFnData, TError, TData, TQueryKey>,
  ): Promise<TData> {
    const query = queryClient.getQueryCache().build(queryClient, queryClient.defaultQueryOptions(fetchOptions));
    const last = shown.get(query);
    if (last?.landing) {
      await last.landing;
      // The app can have removed the query meanwhile.
      return fetchCurrent(queryClient, fetchOptions);
    }
    const before = { data: query.state.data, count: query.state.dataUpdateCount };
    // `restore` marks what it puts in the client as invalidated.
    const stored = query.state.isInvalidated || shownBy(query) !== undefined;
    // The refetch is about to start. It starts now, with the query's own options, so the query keeps its retries.
    if (shownBy(query)?.request) query.fetch().catch(() => {});
    const data = await queryClient.fetchQuery<TQueryFnData, TError, TData, TQueryKey>({
      ...fetchOptions,
      // Always stale. "static" returns an invalidated result, and 0 one whose update time is in the future.
      ...(stored && { staleTime: -Infinity }),
      persister: persistFetched,
    });
    // The query's first fetch was running, and gave the stored result.
    if (shown.get(query) !== last) return fetchCurrent(queryClient, fetchOptions);
    // A cancelled fetch resolves with the data from before it. An answer can be the same value, such as `null`: then the
    // query holds it as a new update.
    if (stored && data === before.data && (query.state.data !== data || holds(query, before))) throw new CancelledError();
    return data;
  }

  return {
    persister: persisterFor(),

    persisterAs: (key, schema) => persisterFor(hashKey(key))(schema),

    fetchCurrent,

    scope(scope) {
      // Server module state is shared by every request.
      if (onServer()) return;
      listen();
      if (!scope) {
        active = undefined;
        forget();
        adopt(undefined);
        return;
      }
      const id = JSON.stringify([scope.version, scope.owner]);
      if (active?.id === id) return;
      if (id !== listed) forget(id);
      active = { id, generation };
      adopt(id);
      if (swept) return;
      swept = true;
      const { version } = scope;
      void idle().then(() => safely((conn) => sweep(conn, version, maxAgeMs, maxResults)));
    },

    async clear() {
      end();
      if (onServer()) return;
      listen();
      preloaded.delete(name);
      writeLocal(dir, undefined);
      writeLocal(pages, undefined);
      await safely(wipe);
      channel?.postMessage("clear");
    },

    // oxlint-disable-next-line typescript/consistent-type-assertions -- the schema made the data
    get: async (key, schema) => (active && (await load(active, hashKey(key), schema, false))?.data) as never,

    async set(key, data) {
      if (active) await change(active, hashKey(key), { kind: "put", data });
    },
  };
}
