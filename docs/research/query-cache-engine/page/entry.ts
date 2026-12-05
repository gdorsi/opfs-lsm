/**
 * One page for the load measurements. The query string says what runs:
 *   engine   idb | opfs | kv | kv-settled
 *   mode     load (all 20 results parsed and in hand) | render (a QueryClient and observers, first frame)
 *   variant  none: the store opens when the app asks. early: it opens in the entry module, no page list.
 *            list: the page list's reads start in the entry module. inline: they start in an inline script.
 *            In render mode, none is the persister alone and list is preload and restore.
 * Every time is `performance.now()`, which counts from the navigation start.
 */
import { hashKey, hydrate, QueryClient, QueryObserver } from "@tanstack/query-core";
import { COUNT, keyOf, wrongSlots } from "./data.ts";
import { S, frame, isKv, kvPersister, kvReads, resources, sleep, slots, type Engine, type Hit } from "./store.ts";

const query = new URLSearchParams(location.search);
const engine = query.get("engine") as Engine;
const mode = query.get("mode") ?? "load";
const variant = query.get("variant") ?? "none";
const t: Record<string, number> = { entry: performance.now() };
const done = (extra: object) =>
  window.__resolve({ engine, mode, variant, loadMark: sessionStorage.getItem("qc.mark"), t, resources: resources(), ...extra });

type Started = { data: (unknown | undefined)[]; storedAt: number[] };
const parseHits = (hits: (Hit | undefined)[]): Started => ({
  data: hits.map((hit) => (hit ? JSON.parse(hit.text) : undefined)),
  storedAt: hits.map((hit) => hit?.storedAt ?? 0),
});

// `parsed` is when all 20 results are in hand, parsed: not when the app's code has loaded to ask for them.
const mark = (s: Started) => ((t.parsed = performance.now()), s);

// The reads that start before the app asks, if the variant says so.
let started: Promise<Started> | undefined;
let opened: ReturnType<typeof S.openOnly> | undefined;
const cache = isKv(engine) ? kvPersister(engine, t) : undefined;
if (variant === "list") {
  started = cache
    ? kvReads(cache).then((data) => mark({ data, storedAt: data.map(() => Date.now()) }))
    : S.run(engine).then(({ hits, t: parts }) => (Object.assign(t, { listed: parts.listed, open: parts.open, read: parts.read }), mark(parseHits(hits))));
} else if (variant === "inline") {
  started = window.__inline!.then(({ hits, t: parts }) => (Object.assign(t, { listed: parts.listed, open: parts.open, read: parts.read }), mark(parseHits(hits))));
} else if (variant === "early" && !cache) {
  opened = S.openOnly(engine);
}

// The app's own code, loaded on demand.
const app = await import("virtual:app");
app.ready();
t.app = performance.now();

async function readNow(): Promise<Started> {
  if (cache) {
    const data = await kvReads(cache);
    return { data, storedAt: data.map(() => Date.now()) };
  }
  const { store, dir } = opened ? await opened : { store: await S.open(engine, localStorage.getItem("qc.dir")), dir: localStorage.getItem("qc.dir") };
  t.open = performance.now();
  return parseHits(await S.readAll(engine, store, dir, slots));
}

if (mode === "load") {
  const got = await (started ?? readNow().then(mark));
  done({ bad: wrongSlots(got.data), stored: got.storedAt.every((at) => at > 0) });
} else {
  await render();
}

async function render() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 0 } } });
  // A fetch that answers with something no seeded result equals, so a result that did not come from the store shows as wrong.
  const network = async ({ queryKey }: { queryKey: readonly unknown[] }) => {
    await sleep(400);
    return { network: queryKey };
  };
  let storeOpen: ReturnType<typeof S.open> | undefined;
  const persister = cache
    ? cache.persister
    : async (queryFn: (c: never) => unknown, context: never, q: { queryHash: string }) => {
        const dir = localStorage.getItem("qc.dir");
        const store = await (storeOpen ??= S.open(engine, dir));
        const [hit] = await S.readAll(engine, store, dir, [{ slot: q.queryHash }]);
        return hit ? JSON.parse(hit.text) : queryFn(context);
      };

  if (started) {
    // restore: waits for the reads, at most 50 ms, then hydrates what arrived.
    const timeout = Symbol();
    const result = await Promise.race([started!.then((s) => ((t.reads = performance.now()), s)), sleep(50).then(() => timeout)]);
    t.restoreEnd = performance.now();
    if (result !== timeout) {
      const { data, storedAt } = result as Started;
      hydrate(client, {
        mutations: [],
        queries: data.flatMap((value, i) =>
          value === undefined
            ? []
            : [
                {
                  queryKey: keyOf(i),
                  queryHash: hashKey(keyOf(i)),
                  state: {
                    data: value,
                    dataUpdateCount: 1,
                    dataUpdatedAt: storedAt[i]!,
                    error: null,
                    errorUpdateCount: 0,
                    errorUpdatedAt: 0,
                    fetchFailureCount: 0,
                    fetchFailureReason: null,
                    fetchMeta: null,
                    isInvalidated: true,
                    status: "success" as const,
                    fetchStatus: "idle" as const,
                  },
                },
              ],
        ),
      });
    }
    t.timedOut = result === timeout ? 1 : 0;
  }

  // The app mounts: an observer per query, and the first render reads each one's current result.
  t.mount = performance.now();
  const observers = Array.from({ length: COUNT }, (_, i) => new QueryObserver(client, { queryKey: keyOf(i), queryFn: network, persister: persister as never }));
  const withData = () => observers.filter((o) => o.getCurrentResult().data !== undefined).length;
  const atMount = withData();
  let seen!: (at: number) => void;
  const allData = new Promise<number>((resolve) => (seen = resolve));
  const check = () => {
    if (withData() === COUNT) {
      t.allData ??= performance.now();
      seen(t.allData);
    }
  };
  const unsubscribe = observers.map((o) => o.subscribe(check));
  check();
  const first = frame();
  const firstFrame = await first;
  t.firstFrame = firstFrame;
  const atFirstFrame = withData();
  // The first frame that shows all 20: this one, if they are in already.
  if (atFirstFrame === COUNT) t.dataFrame = firstFrame;
  else {
    await allData;
    t.dataFrame = await frame();
  }
  const bad = wrongSlots(observers.map((o) => o.getCurrentResult().data));
  unsubscribe.forEach((off) => off());
  client.clear();
  done({ atMount, atFirstFrame, bad });
}
