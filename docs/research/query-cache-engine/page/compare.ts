/**
 * The shipped `@opfs-lsm/tanstack-query` against #577's kv persister, each used as an app uses it. The hash says what runs:
 *   kv           #577: `createQueryPersister({ name })` on kv, the persister alone.
 *   idb          the IndexedDB engine, the persister alone.
 *   idb-restore  the IndexedDB engine, `preload()` first in the entry module and `restore()` before the app mounts.
 *   seed         stores the 20 results through the IndexedDB engine, which also writes this page's list.
 * The hash, not the query string, so every configuration shares one page list (`pathname + search`).
 */
import { QueryClient, QueryObserver } from "@tanstack/query-core";
import { createQueryPersister } from "../../../../packages/tanstack-query/dist/index.js";
import { preload, queryStore, restore } from "../../../../packages/tanstack-query/dist/preload.js";
import { COUNT, OWNER, VERSION, anything, keyOf, makeText, wrongSlots } from "./data.ts";
import { createQueryPersister as createKvPersister } from "./kv-persister.ts";
import { frame, sleep } from "./store.ts";

const NAME = "qc-pkg";
const store = queryStore({ name: NAME });
const which = location.hash.slice(1);
const t: Record<string, number> = { entry: performance.now() };
if (which === "idb-restore") preload(store);

const scope = { version: VERSION, owner: OWNER };
const done = (extra: object) => window.__resolve({ which, loadMark: sessionStorage.getItem("qc.mark"), t, bad: [], ...extra });
const network = async ({ queryKey }: { queryKey: readonly unknown[] }) => {
  // The same text as stored, so a refetch leaves the store as seeded. A result in the client before 400 ms came from the store.
  await sleep(400);
  return JSON.parse(makeText(Number(queryKey[1])));
};

if (which === "seed") await seed();
else await measure();

async function seed() {
  localStorage.removeItem(`${NAME}.dir`);
  localStorage.removeItem(`${NAME}.pages`);
  await new Promise<void>((resolve) => {
    const request = indexedDB.deleteDatabase(NAME);
    request.onsuccess = request.onerror = request.onblocked = () => resolve();
  });
  const cache = createQueryPersister(store);
  cache.scope(scope);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  for (let i = 0; i < COUNT; i++) {
    await client.fetchQuery({ queryKey: keyOf(i), queryFn: () => JSON.parse(makeText(i)), persister: cache.persister(anything) });
  }
  // The writes run when idle, and the page list once the page settles.
  const until = performance.now() + 10_000;
  for (;;) {
    const stored = await Promise.all(Array.from({ length: COUNT }, (_, i) => cache.get(keyOf(i), anything)));
    const pages = JSON.parse(localStorage.getItem(`${NAME}.pages`) ?? "{}") as { pages?: Record<string, { keys: unknown[] }> };
    const listed = pages.pages?.[location.pathname + location.search]?.keys.length ?? 0;
    if (wrongSlots(stored).length === 0 && listed === COUNT) return done({ listed });
    if (performance.now() > until) return done({ bad: wrongSlots(stored), listed });
    await sleep(50);
  }
}

async function measure() {
  // The app's own code, loaded on demand, as a router or a lazy screen loads it.
  const app = await import("virtual:app");
  app.ready();
  t.app = performance.now();

  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
  const cache = which === "kv" ? createKvPersister({ name: "qc-kv" }) : createQueryPersister(store);
  cache.scope(scope);
  const persister = which === "kv" ? (cache as ReturnType<typeof createKvPersister>).persister : (cache as ReturnType<typeof createQueryPersister>).persister(anything);
  if (which === "idb-restore") {
    await restore(client, store, { timeoutMs: 50, schemaFor: () => anything });
    t.restored = performance.now();
  }

  t.mount = performance.now();
  const observers = Array.from(
    { length: COUNT },
    (_, i) => new QueryObserver(client, { queryKey: keyOf(i), queryFn: network, persister: persister as never }),
  );
  const withData = () => observers.filter((o) => o.getCurrentResult().data !== undefined).length;
  const atMount = withData();
  let seen!: () => void;
  const allData = new Promise<void>((resolve) => (seen = resolve));
  const check = () => {
    if (withData() < COUNT) return;
    t.allData ??= performance.now();
    seen();
  };
  const unsubscribe = observers.map((o) => o.subscribe(check));
  check();
  t.firstFrame = await frame();
  const atFirstFrame = withData();
  if (atFirstFrame === COUNT) t.dataFrame = t.firstFrame;
  else {
    await allData;
    t.dataFrame = await frame();
  }
  const bad = wrongSlots(observers.map((o) => o.getCurrentResult().data));
  unsubscribe.forEach((off) => off());
  done({ atMount, atFirstFrame, bad, fromStore: t.allData! - t.mount < 400 });
}
