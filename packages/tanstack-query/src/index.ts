import type { StandardSchemaV1 } from "@standard-schema/spec";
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
import {
  DEFAULT_MAX_AGE_MS,
  DEFAULT_NAME,
  decode,
  dirKey,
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
} from "./store.js";
import { apply, discard as discardStored, sweep, wipe, type Change } from "./writes.js";

/** Whose results the persister reads and writes. */
export type QueryPersisterScope = {
  /** Your app's build or data version. Results of every other version are dropped. */
  version: string;
  /** Who the results belong to, such as a user and an organization. */
  owner: readonly string[];
};

export type QueryPersisterOptions = {
  /** The IndexedDB database. Every tab that uses it shares the stored results. Default `"qc"`. */
  name?: string;
  /** How long a stored result is shown. Default 7 days. */
  maxAgeMs?: number;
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
  /** `queryClient.fetchQuery` that never returns a stored result, and stores what it fetches. */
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
  /** `<hash(version)>.<hash(owner)>`: the raw owner never reaches storage. Undefined when it cannot be hashed. */
  id: Promise<string | undefined>;
  ready: string | undefined;
  generation: number;
};
type Run<T, TQueryKey extends QueryKey> = (context: QueryFunctionContext<TQueryKey>) => T | Promise<T>;
/** Set the moment a request answers, so a stored result read after it is not taken for what the request replaces. */
type Request = { completed: boolean };
/** What a request leaves: its data, stored as JSON, with the stored text it read as `before`, or no result. */
type Outcome = { kind: "put"; data: unknown; before?: string | undefined } | { kind: "delete" };
type Job = { generation: number; scope: string; slot: string; at: number; outcome: Outcome };

const PAGES = 50;
const idle = () =>
  new Promise<void>((resolve) =>
    typeof requestIdleCallback === "function" ? requestIdleCallback(() => resolve(), { timeout: 1000 }) : setTimeout(resolve, 0),
  );

/** The change `job` makes in the store. None for data with no JSON text. */
function changeOf({ scope, slot, at, outcome }: Job): Change | undefined {
  if (outcome.kind === "delete") return { kind: "delete", scope, slot };
  let text: string | undefined;
  try {
    text = JSON.stringify(outcome.data);
  } catch {}
  return text === undefined ? undefined : { kind: "put", scope, slot, at, text, before: outcome.before };
}

// 32 hex characters: enough to tell versions and owners apart.
async function hash(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(bytes.subarray(0, 16), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function scopeId({ version, owner }: QueryPersisterScope): Promise<string | undefined> {
  try {
    return (await Promise.all([hash(version), hash(JSON.stringify(owner))])).join(".");
  } catch {
    return undefined;
  }
}

// TanStack hands a persister the context it built for this queryFn.
// oxlint-disable-next-line typescript/consistent-type-assertions -- see above
const asRun = <T, K extends QueryKey, P>(queryFn: QueryFunction<T, K, P>) => queryFn as Run<T, K>;

/**
 * Keeps the last result of a query in an IndexedDB database, so the next
 * visit shows it while the query fetches the current one.
 */
export function createQueryPersister(options: QueryPersisterOptions = {}): QueryPersister {
  const { name = DEFAULT_NAME, maxAgeMs = DEFAULT_MAX_AGE_MS, timeoutMs = 1000, maxResults = 1000 } = options;

  // A store that fails or never answers reads as nothing stored and drops the write.
  async function safely<T>(operation: (conn: Conn) => Promise<T>, fallback: T): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        open(name).then(operation),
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

  // Page lists: the keys of the `persister` queries read per URL on this page, written to localStorage.
  const recorded = new Map<string, Map<string, QueryKey>>();
  const unwritten = new Set<string>();
  let listening = false;

  function adopt(id: string | undefined) {
    const early = preloaded.get(name);
    if (early && early.scope !== id) preloaded.delete(name);
    if (readLocal(dirKey(name)) === id) return;
    writeLocal(dirKey(name), id);
    writeLocal(pagesKey(name), id && JSON.stringify({ scope: id, pages: {} }));
  }

  function flushPages() {
    const scope = active?.ready;
    if (unwritten.size === 0 || !scope) return;
    const stored = readPages(name, scope);
    const now = Date.now();
    let changed = false;
    for (const url of unwritten) {
      const list = [...(recorded.get(url)?.values() ?? [])];
      const prior = stored.pages[url];
      const newest = prior && Object.values(stored.pages).every((page) => page.at <= prior.at);
      if (prior && newest && JSON.stringify(prior.keys) === JSON.stringify(list)) continue;
      stored.pages[url] = { at: now, keys: list };
      changed = true;
    }
    unwritten.clear();
    if (!changed) return;
    const urls = Object.entries(stored.pages).sort((a, b) => b[1].at - a[1].at);
    stored.pages = Object.fromEntries(urls.slice(0, PAGES));
    writeLocal(pagesKey(name), JSON.stringify(stored));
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
    const settled = () => void idle().then(() => active?.id).then(flushPages);
    if (document.readyState === "complete") settled();
    else addEventListener("load", settled, { once: true });
  }

  const fresh = (storedAt: number) => Date.now() - storedAt <= maxAgeMs;

  /** The stored result of `slot` as `schema` reads it. One that fails the schema is deleted. */
  async function load(scope: Scope, slot: string, schema: StandardSchemaV1, preloadedFirst: boolean) {
    const id = await scope.id;
    if (!id) return undefined;
    const early = preloadedFirst ? preloaded.get(name) : undefined;
    const taken = early?.scope === id ? early.hits.get(slot) : undefined;
    if (taken) early?.hits.delete(slot);
    const found = await safely(async (conn) => {
      const hit = taken ? await taken.hit : (await read(conn, id, [slot]))[0];
      if (!hit || !fresh(hit.storedAt)) return undefined;
      return { hit, decoded: await decode(schema, hit.text) };
    }, undefined);
    if (!found) return undefined;
    if (!found.decoded) {
      takeKnown(scope, slot);
      void discard(scope, slot, found.hit.text);
      return undefined;
    }
    return { storedAt: found.hit.storedAt, text: found.hit.text, data: found.decoded.data };
  }

  // At most one change per result runs at a time, and the latest one wins while another is queued.
  const queued = new Map<string, { job: Job; done: Promise<void> }>();
  const running = new Map<string, Promise<void>>();

  function schedule(job: Job): Promise<void> {
    const key = `${job.scope}\0${job.slot}`;
    const waiting = queued.get(key);
    if (waiting) {
      waiting.job = job;
      return waiting.done;
    }
    const entry = { job, done: Promise.resolve() };
    entry.done = (running.get(key) ?? Promise.resolve()).then(idle).then(async () => {
      queued.delete(key);
      const { job: next } = entry;
      if (next.generation !== generation) return;
      const change = changeOf(next);
      if (change) await safely((conn) => apply(conn, change), undefined);
    });
    queued.set(key, entry);
    running.set(key, entry.done);
    void entry.done.finally(() => running.get(key) === entry.done && running.delete(key));
    return entry.done;
  }

  const takeKnown = (scope: Scope, slot: string) => {
    if (!scope.ready) return undefined;
    const key = knownKey(name, scope.ready, slot);
    const text = known.get(key);
    known.delete(key);
    return text;
  };

  async function change(scope: Scope, slot: string, outcome: Outcome) {
    const id = await scope.id;
    if (!id || scope.generation !== generation) return;
    await schedule({ generation, scope: id, slot, at: Date.now(), outcome });
  }

  // Deletes a result that cannot be decoded, unless a request replaced it since it was read.
  async function discard(scope: Scope, slot: string, only: string) {
    const id = await scope.id;
    if (!id || scope.generation !== generation) return;
    await safely((conn) => discardStored(conn, id, slot, only), undefined);
  }

  // Ends the scope and stops every running request from storing its result.
  function end() {
    active = undefined;
    generation++;
    recorded.clear();
    unwritten.clear();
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
    state: Request = { completed: false },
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

  // The refetch a restore starts, picked up when TanStack calls the persister again.
  const started = new WeakMap<Query, Promise<unknown>>();

  async function persistUnder<T, K extends QueryKey>(
    slot: string,
    schema: StandardSchemaV1,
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
    const state: Request = { completed: false };
    const request = fetchAndKeep(slot, run, context, query, scope, state);
    if (query.state.data !== undefined) return request;
    // Only an answer beats the stored result. A failure waits for it, so the
    // page shows the stored result next to the error.
    const answered = request.then(
      () => undefined,
      () => new Promise<undefined>(() => {}),
    );
    const stored = await Promise.race([load(scope, slot, schema, true), answered]);
    if (!stored) return request;
    request.catch(() => {});
    started.set(query, request);
    if (!state.completed && scope.ready) known.set(knownKey(name, scope.ready, slot), stored.text);
    // After the stored result is on the query: its update time is when it was
    // stored, and the query fetches the current one whatever its staleTime.
    notifyManager.schedule(() => {
      query.setState({ dataUpdatedAt: stored.storedAt });
      query.fetch().catch(() => {});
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
      return persistUnder(slot ?? query.queryHash, schema, asRun(queryFn), context, query);
    };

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
    persister: persisterFor(),

    persisterAs: (key, schema) => persisterFor(hashKey(key))(schema),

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
        recorded.clear();
        unwritten.clear();
        adopt(undefined);
        return;
      }
      const next: Scope = { ready: undefined, generation, id: scopeId(scope).then((id) => (next.ready = id)) };
      active = next;
      void next.id.then((id) => {
        if (active !== next) return;
        adopt(id);
        if (swept || !id) return;
        swept = true;
        void idle().then(() => safely((conn) => sweep(conn, `${id.split(".")[0]}.`, maxAgeMs, maxResults), undefined));
      });
    },

    async clear() {
      end();
      if (typeof window === "undefined") return;
      listen();
      preloaded.delete(name);
      writeLocal(dirKey(name), undefined);
      writeLocal(pagesKey(name), undefined);
      await safely(wipe, undefined);
      channel?.postMessage("clear");
    },

    // oxlint-disable-next-line typescript/consistent-type-assertions -- the schema made the data
    get: async (key, schema) => (active && (await load(active, hashKey(key), schema, false))?.data) as never,

    async set(key, data) {
      if (active) await change(active, hashKey(key), { kind: "put", data });
    },
  };
}
