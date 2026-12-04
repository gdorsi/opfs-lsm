# @opfs-lsm/tanstack-query

A [TanStack Query](https://tanstack.com/query) persister on [`@opfs-lsm/kv`](../kv/README.md). A query starts from the result it fetched last time, in any tab, while it fetches the current one.

```sh
pnpm add @opfs-lsm/tanstack-query @opfs-lsm/kv @tanstack/react-query
```

```ts
import { createQueryPersister } from "@opfs-lsm/tanstack-query";
import { queryOptions } from "@tanstack/react-query";

export const cache = createQueryPersister({ name: "query-cache" });

// once you know who is signed in
cache.scope({ version: BUILD_ID, owner: [user.id, org.id] });

const dashboard = (id: string) =>
  queryOptions({
    queryKey: ["dashboard", id],
    queryFn: () => fetchDashboard(id),
    persister: cache.persister,
  });
```

| Option | Default | Meaning |
| --- | --- | --- |
| `name` | required | The kv database. Tabs that pass the same name share results. |
| `maxAgeMs` | 7 days | A stored result older than this is not shown. |
| `timeoutMs` | 1000 | A read that takes longer counts as nothing stored, and a write is dropped. |
| `openDb` | `openDb({ name })` | Opens the database. kv loads on the first read, not on import. |

## What a query does

| Stored result | Query |
| --- | --- |
| none | fetches, then stores the result |
| yes | returns it at once, and its `dataUpdatedAt` is when it was stored. Then it always fetches, whatever its `staleTime` |
| yes, the fetch answers first | returns the fetched result |
| yes, the fetch fails | keeps the stored result and the error, and deletes the stored result |

- Only a `queryFn` result is stored. `setQueryData` is not.
- A result must survive JSON. A `queryFn` that returns a `Date`, `Map`, `Set` or class does not type-check.
- Pass options through `queryOptions`. A bare `fetchQuery({ ..., persister })` infers its data as `unknown`.
- When the store fails to open or answer, queries fetch as if nothing were stored.

## Scope

```ts
cache.scope({ version: BUILD_ID, owner: [user.id, org.id] }); // read and write this owner's results
cache.scope(undefined); // off: queries only fetch
await cache.clear(); // sign-out: delete every owner's results and turn the persister off in every tab
```

- A request stores its result under the scope it started in, even when the scope changed while it ran. After `clear`, it stores nothing.
- The first `scope` of a page load deletes results of other versions and expired results.
- Without a `window`, as on a server, `scope` does nothing, so requests never share results.

## A key that changes on every visit

A key with "now" in it never matches the last visit. Store its result under a key that does:

```ts
queryOptions({
  queryKey: ["panel", id, from.toISOString(), to.toISOString()],
  queryFn: () => fetchPanel(id, from, to),
  persister: cache.persisterAs(["panel", id, "last-hour"]),
});
```

## Current data only

A loader that redirects from a result must not act on a stored one:

```ts
const runbook = await cache.fetchCurrent(queryClient, runbookOptions(id)); // fetches, then stores
```

## Testing

```ts
import "fake-indexeddb/auto";
import { openHarnessDb } from "@opfs-lsm/kv/testing";

const cache = createQueryPersister({
  name: "test",
  openDb: () => openHarnessDb({ name: "test", forceMemory: true }),
});
cache.scope({ version: "test", owner: ["user"] });
await cache.set(["dashboard", "1"], { title: "Stored" }); // seed a stored result
await cache.get(["dashboard", "1"]); // => { title: "Stored" }
```
