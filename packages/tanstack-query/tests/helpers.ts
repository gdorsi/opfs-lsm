import "fake-indexeddb/auto";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setMaxListeners } from "node:events";
import { afterEach, mock } from "node:test";
import { QueryClient, QueryObserver, type QueryKey, type QueryObserverOptions } from "@tanstack/query-core";
import { z } from "zod";
import { createQueryPersister, queryStore, type QueryPersisterOptions, type QueryStoreOptions } from "../src/index.js";
import { open, request } from "../src/store.js";

// The persister is off on a server, where there is no window. These are the parts of a browser it reads.
class MemoryStorage {
  items = new Map<string, string>();
  getItem = (key: string) => this.items.get(key) ?? null;
  setItem = (key: string, value: string) => void this.items.set(key, value);
  removeItem = (key: string) => void this.items.delete(key);
}
const storage = new MemoryStorage();
export const setItem = mock.fn(storage.setItem);
storage.setItem = setItem;
const events = new EventTarget();
setMaxListeners(0, events);
const page = { href: "http://app.test/dash?x=1", pathname: "/dash", search: "?x=1" };
Object.assign(globalThis, {
  window: globalThis,
  localStorage: storage,
  document: { readyState: "complete" },
  addEventListener: events.addEventListener.bind(events),
});
Object.defineProperty(globalThis, "location", { value: page, configurable: true });

/** Moves the page to `path`, such as `/dash?x=1`. */
export function visiting(path: string) {
  const url = new URL(path, "http://app.test");
  Object.assign(page, { href: url.href, pathname: url.pathname, search: url.search });
}
export const leavePage = () => events.dispatchEvent(new Event("pagehide"));
export const local = (key: string) => storage.getItem(key);

export const scope = { version: "build-1", owner: ["user-1", "org-a"] };
export const listKey = ["dashboards", "list"];
/** The shape of every list the tests store. */
export const strings = z.array(z.string());

const cleanups: (() => unknown)[] = [];
export const onCleanup = (cleanup: () => unknown) => void cleanups.push(cleanup);
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  mock.restoreAll();
  mock.timers.reset();
  storage.items.clear();
  setItem.mock.resetCalls();
  visiting("/dash?x=1");
});

const fresh = () => `t${randomUUID().slice(0, 8)}`;

/** A persister on a new database, as a browser's would be. */
export function setup(options: QueryStoreOptions & QueryPersisterOptions = {}) {
  const store = queryStore({ ...options, name: options.name ?? fresh() });
  const cache = createQueryPersister(store, options);
  onCleanup(() => cache.clear());
  return { name: store.name, store, cache, keys: () => storedSlots(store.name) };
}

export const client = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settled) => (resolve = settled));
  return { promise, resolve };
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
/** Lets a scheduled write land, for checks that nothing was stored. */
export const settle = () => wait(20);
/** Answers after the stored result has been read. */
export const later = <T>(answer: () => T) => wait(50).then(answer);

export async function waitFor(check: () => unknown, timeoutMs = 1000) {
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

/** The stores of a database, as the persister's connection sees them. */
async function readStores(name: string) {
  const { db } = await open(name);
  const tx = db.transaction(["r", "t", "meta"]);
  const [keys, texts, times, epoch] = await Promise.all([
    request(tx.objectStore("r").getAllKeys()),
    request(tx.objectStore("r").getAll()),
    request(tx.objectStore("t").getAll()),
    request(tx.objectStore("meta").get("epoch")),
  ]);
  return { keys: keys.map((key) => String((key as string[])[1])), texts: texts as string[], times: times as number[], epoch: epoch as string };
}
const storedSlots = async (name: string) => (await readStores(name)).keys;
export const storedTimes = async (name: string) => (await readStores(name)).times;
export const storedEpoch = async (name: string) => (await readStores(name)).epoch;

/** The next databases take `ms` to open. */
export function slowOpen(ms: number) {
  const real = indexedDB.open.bind(indexedDB);
  mock.method(indexedDB, "open", (...args: Parameters<typeof real>) => {
    return new Proxy(real(...args), {
      set: (target, property, value) => Reflect.set(target, property, property === "onsuccess" ? () => setTimeout(value, ms) : value),
    });
  });
}

/** What another tab does on sign-out: a new epoch and empty stores, in one transaction. */
export async function wipeAsAnotherTab(name: string) {
  const { db } = await open(name);
  const tx = db.transaction(["r", "t", "meta"], "readwrite");
  tx.objectStore("meta").put(randomUUID(), "epoch");
  tx.objectStore("r").clear();
  tx.objectStore("t").clear();
  await new Promise((resolve) => (tx.oncomplete = resolve));
}

/** A new page load: the same stored results and page lists, under a name this page has not opened. */
export async function reloaded(name: string): Promise<string> {
  const next = fresh();
  const { db } = await open(name);
  const from = db.transaction(["r", "t"]);
  const [keys, texts, times] = await Promise.all([
    request(from.objectStore("r").getAllKeys()),
    request(from.objectStore("r").getAll()),
    request(from.objectStore("t").getAll()),
  ]);
  const copy = await new Promise<IDBDatabase>((resolve) => {
    const opening = indexedDB.open(next, 1);
    opening.onupgradeneeded = () => {
      for (const store of ["r", "t", "meta"]) opening.result.createObjectStore(store);
      opening.transaction?.objectStore("meta").put(randomUUID(), "epoch");
    };
    opening.onsuccess = () => resolve(opening.result);
  });
  const into = copy.transaction(["r", "t"], "readwrite");
  keys.forEach((key, i) => {
    into.objectStore("r").put(texts[i], key);
    into.objectStore("t").put(times[i], key);
  });
  await new Promise((resolve) => (into.oncomplete = resolve));
  copy.close();
  const pages = storage.getItem(`${name}.pages`);
  if (pages !== null) storage.setItem(`${next}.pages`, pages);
  return next;
}

/** One visit: a page that fetches `list` under `queryKey`, which stores it. */
export async function visit(cache: ReturnType<typeof setup>["cache"], list: string[], queryKey: QueryKey = listKey) {
  await client().fetchQuery<string[]>({ queryKey, queryFn: () => list, persister: cache.persister(strings) });
  await waitFor(async () => assert.deepEqual(await cache.get(queryKey, strings), list));
}

/** A component that shows the query: every data value it rendered. */
export function observe(queryClient: QueryClient, options: QueryObserverOptions<string[], Error, string[], string[], QueryKey>) {
  const shown: (string[] | undefined)[] = [];
  const observer = new QueryObserver(queryClient, options);
  onCleanup(observer.subscribe((result) => shown.push(result.data)));
  return { shown, latest: () => observer.getCurrentResult() };
}

/** A page that read `list` under `listKey` on `/dash?x=1`, with its page list written, and the next load of it. */
export async function lastVisit(list = ["checkout", "web"], options: Parameters<typeof setup>[0] = {}) {
  const earlier = setup();
  earlier.cache.scope(scope);
  await visit(earlier.cache, list);
  await waitFor(() => assert.ok(local(`${earlier.name}.pages`)?.includes("dashboards")));
  return setup({ name: await reloaded(earlier.name), ...options });
}

/** Makes every stored result `ms` older. */
export async function age(name: string, ms: number) {
  const { db } = await open(name);
  const [keys, times] = await Promise.all([request(db.transaction("t").objectStore("t").getAllKeys()), storedTimes(name)]);
  const tx = db.transaction("t", "readwrite");
  keys.forEach((key, i) => tx.objectStore("t").put(times[i]! - ms, key));
  await new Promise((resolve) => (tx.oncomplete = resolve));
}

/** Replaces the text of every stored result, as an older build or a damaged store would leave it. */
export async function overwriteStored(name: string, text: string) {
  const { db } = await open(name);
  const keys = await request(db.transaction("r").objectStore("r").getAllKeys());
  const tx = db.transaction("r", "readwrite");
  for (const key of keys) tx.objectStore("r").put(text, key);
  await new Promise((resolve) => (tx.oncomplete = resolve));
}
