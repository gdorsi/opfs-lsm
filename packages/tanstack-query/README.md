# @opfs-lsm/tanstack-query

A [TanStack Query](https://tanstack.com/query) persister on IndexedDB. A query starts from the result it fetched last time, in any tab, while it fetches the current one. `preload` and `restore` put those results in the `QueryClient` before the first render.

```sh
pnpm add @opfs-lsm/tanstack-query @tanstack/react-query
```

```ts
import { createQueryPersister, queryStore } from "@opfs-lsm/tanstack-query";
import { queryOptions } from "@tanstack/react-query";
import { z } from "zod";

export const cache = createQueryPersister(queryStore());

// once you know who is signed in
cache.scope({ version: BUILD_ID, owner: [user.id, org.id] });

const Dashboard = z.object({ title: z.string(), updatedAt: z.coerce.date() });

const dashboard = (id: string) =>
  queryOptions({
    queryKey: ["dashboard", id],
    queryFn: () => fetchDashboard(id), // must return what Dashboard outputs
    persister: cache.persister(Dashboard),
  });
```

Each persisted query passes a [Standard Schema](https://standardschema.dev) (zod, valibot, ArkType, ...) that checks the stored value when it is read back. Its output is the query's data, and `z.coerce.date()` turns the stored text back into a `Date`.

```ts
// the defaults: tabs that pass the same name share the database, and an older result is not shown
queryStore({ name: "qc", maxAgeMs: 7 * 24 * 60 * 60 * 1000 });
```

| `createQueryPersister(store, options)` | Default | Meaning |
| --- | --- | --- |
| `timeoutMs` | 1000 | How long a query waits for a read, and the next write for the one before. |
| `maxResults` | 1,000 | Once per page load, the oldest results above this are deleted. |

## What a query does

| Stored result | Query |
| --- | --- |
| none | fetches, then stores the result |
| yes | returns it at once, and its `dataUpdatedAt` is when it was stored. Then it always fetches, whatever its `staleTime` |
| yes, the fetch answers first | returns the fetched result |
| yes, the fetch fails | keeps the stored result and the error, and deletes the stored result |
| yes, but it is not JSON or fails the schema | deletes it and fetches, as if none were stored |

- Only a `queryFn` result is stored. `setQueryData` is not.
- A result is stored as JSON text. A `Date` comes back as a string, so the schema must turn it back, as `z.coerce.date()` does.
- Pass options through `queryOptions`. A bare `fetchQuery({ ..., persister })` infers its data as `unknown`.
- When the store fails to open or answer, queries fetch as if nothing were stored.

## Show stored results at the first render

A query with a `persister` starts `pending` and reads the store inside its fetch, so the first render shows a loading state. `preload` and `restore` read the results before the app renders:

```ts
// store.ts: it imports only the small preload entry, so the entry module loads no persister code
import { queryStore } from "@opfs-lsm/tanstack-query/preload";

export const store = queryStore(); // preload, restore and the persister read the same database

// cache.ts
import { createQueryPersister } from "@opfs-lsm/tanstack-query";
import { store } from "./store";

export const cache = createQueryPersister(store);

// entry.tsx
import { preload, restore } from "@opfs-lsm/tanstack-query/preload";
import type { QueryKey } from "@tanstack/react-query";
import { store } from "./store";
import { cache } from "./cache";

preload(store); // first thing in the entry module; preload(store, href) before a client navigation

// the schema of each query key, the one its persister gets
const schemaFor = (queryKey: QueryKey) => (queryKey[0] === "dashboard" ? Dashboard : undefined);

cache.scope({ version: BUILD_ID, owner: [user.id, org.id] });
await restore(queryClient, store, { schemaFor, timeoutMs: 50 });
createRoot(root).render(<App />);
```

| Call | Does |
| --- | --- |
| `preload(store, href?)` | Finds the queries the page at `href` (default: this one) used last time, and starts reading all of them at once. |
| `restore(queryClient, store, { schemaFor, timeoutMs? })` | Waits at most `timeoutMs` (default 50), then puts what it read, as its schema decoded it, in `queryClient`, marked invalidated. |

- The first render shows the stored result and the query still refetches, whatever its `staleTime`. With `refetchOnMount: false` it does not refetch.
- A result that arrives after `timeoutMs` reaches its query through the persister.
- A result with no schema (`schemaFor` returns `undefined`) is not restored and stays for the persister. One that fails its schema is not restored and is deleted.
- Only `persister` queries are restored, not `persisterAs` ones.
- `restore` shows the last owner's results, so call it only when the owner is known at startup.
- Both do nothing without a `window`, and nothing breaks without them.

## Scope

```ts
cache.scope({ version: BUILD_ID, owner: [user.id, org.id] }); // read and write this owner's results
cache.scope(undefined); // off: queries only fetch
await cache.clear(); // sign-out: delete every owner's results and turn the persister off in every tab
```

- A request stores its result under the scope it started in, even when the scope changed while it ran. After `clear`, it stores nothing, in any tab.
- The first `scope` of a page load deletes results of other versions, expired results and the oldest above `maxResults`.
- Without a `window`, as on a server, `scope` does nothing, so requests never share results.

## A key that changes on every visit

A key with "now" in it never matches the last visit. Store its result under a key that does:

```ts
queryOptions({
  queryKey: ["panel", id, from.toISOString(), to.toISOString()],
  queryFn: () => fetchPanel(id, from, to),
  persister: cache.persisterAs(["panel", id, "last-hour"], Panel),
});
```

## Current data only

A loader that redirects from a result must not act on a stored one:

```ts
const runbook = await cache.fetchCurrent(queryClient, runbookOptions(id)); // fetches, then stores
```

When the query shows a stored or invalidated result and its refetch is cancelled, `fetchCurrent` rejects with a `CancelledError`.

## Where results live

| Where | Holds |
| --- | --- |
| IndexedDB `r` | The JSON text of each result, by `[scope, query hash]`. |
| IndexedDB `t` | When each result was stored, by the same key. A refetch that returns the same text writes only this. |
| IndexedDB `meta` | A random epoch. `clear` replaces it, and a write from a tab that read an older one lands nothing. |
| localStorage `<name>.pages` | The current scope, and the query keys each of its last 50 URLs used, for `preload`. |

## Testing

```ts
import "fake-indexeddb/auto";
import { z } from "zod";

globalThis.window = globalThis; // the persister is off without a window

const cache = createQueryPersister(queryStore({ name: "test" }));
cache.scope({ version: "test", owner: ["user"] }); // its BroadcastChannel keeps Node running: node --test --test-force-exit
await cache.set(["dashboard", "1"], { title: "Stored" }); // seed a stored result
await cache.get(["dashboard", "1"], z.object({ title: z.string() })); // => { title: "Stored" }
```
