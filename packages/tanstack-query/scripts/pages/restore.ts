// A page of a returning visitor. The hash says what it does:
//   #seed     a first visit: fetch three queries, which stores them and the page list
//   #restore  preload, restore, then mount: an observer per query records every result it renders
//   #plain    the same without preload and restore, to show what the first render is without them
import { createQueryPersister } from "@opfs-lsm/tanstack-query";
import { preload, queryStore, restore } from "@opfs-lsm/tanstack-query/preload";
import { QueryClient, QueryObserver, type QueryKey } from "@tanstack/query-core";
import { z } from "zod";

const mode = location.hash.slice(1);
const name = "restore";
const scope = { version: "build-1", owner: ["user-1"] };
const keys: QueryKey[] = [1, 2, 3].map((id) => ["issue", id]);
const issue = z.object({ title: z.string() });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Shown = { id: number; status: string; fetchStatus: string; title: string | undefined };
const shown: Shown[] = [];
const calls: number[] = [];
let firstRender: Shown[] = [];

const store = queryStore({ name });
const cache = createQueryPersister({ store });
async function main() {
  if (mode === "restore") preload(store);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (mode === "restore") await restore(queryClient, store, { timeoutMs: 1000, schemaFor: () => issue });

  cache.scope(scope);
  const title = mode === "seed" ? "seeded" : "current";
  const observers = keys.map(
    (queryKey, i) =>
      new QueryObserver<z.output<typeof issue>>(queryClient, {
        queryKey,
        queryFn: async () => {
          calls.push(i);
          await sleep(300);
          return { title: `${title} ${i + 1}` };
        },
        persister: cache.persister(issue),
      }),
  );
  const view = (i: number): Shown => {
    // What a component's render reads: React's useQuery does the same.
    const observer = observers[i]!;
    const result = observer.getOptimisticResult({ ...queryClient.defaultQueryOptions(observer.options), _optimisticResults: "optimistic" });
    return { id: i + 1, status: result.status, fetchStatus: result.fetchStatus, title: result.data?.title };
  };
  // The app mounts: the first render reads each observer's result, and every change renders again.
  firstRender = observers.map((_, i) => view(i));
  shown.push(...firstRender);
  observers.forEach((observer, i) => observer.subscribe(() => shown.push(view(i))));

  if (mode === "seed") {
    // The page list is written once the page settled, and results on idle.
    for (let tries = 0; ; tries++) {
      const pages = localStorage.getItem(`${name}.pages`) ?? "";
      const seeded = await Promise.all(keys.map(async (key) => (await cache.get(key, issue))?.title.startsWith("seeded")));
      if (seeded.every(Boolean) && pages.includes('"issue"')) break;
      if (tries > 200) throw new Error("the first visit never stored its results");
      await sleep(25);
    }
  } else {
    while (!observers.every((observer) => observer.getCurrentResult().data?.title.startsWith("current"))) await sleep(25);
  }
}

Object.assign(window, {
  ready: Promise.resolve(true),
  done: main().then(() => ({ firstRender, shown, calls })),
});
