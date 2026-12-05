import { hashKey, hydrate, type DehydratedState, type QueryClient } from "@tanstack/query-core";
import { DAY_MS, DEFAULT_NAME, dirKey, known, knownKey, open, preloaded, read, readLocal, readPages } from "./store.js";

/**
 * Starts reading the results the page at `href` used last time. Call it first in the entry module, and before a
 * client navigation. It needs no browser round trip to find them: the page list is in localStorage.
 */
export function preload(href?: string, options: { name?: string } = {}): void {
  // Server module state is shared by every request.
  if (typeof window === "undefined") return;
  const name = options.name ?? DEFAULT_NAME;
  const scope = readLocal(dirKey(name));
  if (!scope) return;
  const url = new URL(href ?? location.href, location.href);
  const keys = readPages(name, scope).pages[url.pathname + url.search]?.keys ?? [];
  let early = preloaded.get(name);
  if (early?.scope !== scope) preloaded.set(name, (early = { scope, hits: new Map() }));
  const listed = early.hits;
  const wanted = keys.map((key) => ({ key, slot: hashKey(key) })).filter(({ slot }) => !listed.has(slot));
  if (wanted.length === 0) return;
  const reading = open(name)
    .then((conn) => read(conn, scope, wanted.map(({ slot }) => slot)))
    .catch(() => []);
  wanted.forEach(({ key, slot }, i) => listed.set(slot, { key, hit: reading.then((hits) => hits[i]) }));
}

export type RestoreOptions = {
  /** How long to wait for the stored results. Default 50. */
  timeoutMs?: number;
  /** Results older than this are not restored. Use the persister's value. Default 7 days. */
  maxAgeMs?: number;
  /** The database name `preload` read. Default `"qc"`. */
  name?: string;
};

/**
 * Puts the preloaded results in `queryClient`, each marked invalidated, so the first render shows them and the
 * query still refetches. Results that arrive after `timeoutMs` reach their query through the persister.
 */
export async function restore(queryClient: QueryClient, options: RestoreOptions = {}): Promise<void> {
  const { timeoutMs = 50, maxAgeMs = 7 * DAY_MS, name = DEFAULT_NAME } = options;
  const early = preloaded.get(name);
  if (!early) return;
  const queries: DehydratedState["queries"] = [];
  let waiting = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const reads = [...early.hits].map(async ([slot, { key, hit }]) => {
    const found = await hit;
    if (!waiting || !found || Date.now() - found.storedAt > maxAgeMs) return;
    let data: unknown;
    try {
      data = JSON.parse(found.text);
    } catch {
      return;
    }
    early.hits.delete(slot);
    known.set(knownKey(name, early.scope, slot), found.text);
    queries.push({
      queryKey: key,
      queryHash: slot,
      dehydratedAt: found.storedAt,
      state: {
        data,
        dataUpdateCount: 1,
        dataUpdatedAt: found.storedAt,
        error: null,
        errorUpdateCount: 0,
        errorUpdatedAt: 0,
        fetchFailureCount: 0,
        fetchFailureReason: null,
        fetchMeta: null,
        isInvalidated: true,
        status: "success",
        fetchStatus: "idle",
      },
    });
  });
  await Promise.race([Promise.all(reads), new Promise<void>((resolve) => (timer = setTimeout(resolve, timeoutMs)))]);
  clearTimeout(timer);
  waiting = false;
  hydrate(queryClient, { mutations: [], queries });
}
