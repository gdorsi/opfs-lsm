# @opfs-lsm/tanstack-query

## 0.7.0

### Minor Changes

- ab593ae: `fetchCurrent` never returns a stored result. When the query shows one, or its first fetch is about to, `fetchCurrent` waits for the refetch, whatever the `staleTime`. It rejects with a `CancelledError` when the refetch of a stored or invalidated result is cancelled. The package now needs `@tanstack/query-core` 5.85.3 or later.
- 9697ccb: `persister`, `persisterAs` and `get` take their data type from the schema's output as `StandardSchemaV1<unknown, T>`. A call that passes a type argument now names the data, `get<Dashboard>(key, schema)`, not the schema. A call that picks one of two schemas at run time needs that argument.
  
  The scope and the page lists share one localStorage entry, `<name>.pages`. Nothing reads an old `<name>.dir` entry any more, and a page list from an earlier version counts as empty, so the first visit after the upgrade preloads nothing. The main entry is 95 bytes smaller (brotli).
- bf3989c: Store the scope key directly as `JSON.stringify([version, owner])` instead of hashing with `crypto.subtle.digest`: `scope()` is now synchronous, works without `crypto.subtle`, and trims the bundle. Also coalesce concurrent persister and `get` reads into one IndexedDB transaction, delete other-version entries in `sweep` with two key-range deletes, and commit readwrite transactions early with relaxed durability.
- cad37c2: `name` and `maxAgeMs` move into a store that `preload`, `restore` and the persister share, so they always read the same database and expire results at the same age. Create it once with `queryStore({ name, maxAgeMs })`, exported from both entry points, and pass it to each:
  
  ```ts
  const store = queryStore(); // from "@opfs-lsm/tanstack-query/preload"
  preload(store); // was preload(href, { name })
  await restore(queryClient, store, { schemaFor }); // was restore(queryClient, { schemaFor, name, maxAgeMs })
  const cache = createQueryPersister(store); // was createQueryPersister({ name, maxAgeMs })
  ```
  
  `queryStore()` with no options uses the database `"qc"` and 7 days.

### Patch Changes

- fed888f: The results that wait for the tab to be idle are stored in one transaction instead of one each: 20 results (826 KB) are stored in 5.9 ms instead of 13.5 in Chrome.
- d3da2ed: `clear()`, in this tab or another, drops the results `preload` read, so a query of the next scope no longer shows a wiped result first.
- 65afcc5: The request behind a stored result answers at most one fetch. It could stay on the query and answer a later one, over a newer result. It also no longer lands on a query that was removed, or reset and left empty, after it showed the stored result, or whose fetch was cancelled before it did. The refetch of a stored result no longer depends on the `notifyManager` scheduler: under a synchronous or microtask one, a query kept the stored result.
- 21d7ec4: A query read again after `scope()` moved to another owner or version, with no `scope(undefined)` between, is listed for its page again, so the next visit preloads it. Setting the same scope again keeps the page lists.

## 0.6.0

### Minor Changes

- e95f3e9: The persister stores in IndexedDB, read from the main thread, instead of `@opfs-lsm/kv`: no worker, no WebAssembly, and `@opfs-lsm/kv` is no longer a dependency. The `openDb` option is gone, `name` is optional, and `maxResults` caps the stored results. A new `@opfs-lsm/tanstack-query/preload` entry exports `preload` and `restore`, which put a page's stored results in the `QueryClient` before the first render. Sign-out writes a new epoch, so no tab's write lands after it. Every persisted query passes a Standard Schema (zod, valibot, ArkType) that checks a stored result when it is read back: `cache.persister(schema)`, `cache.persisterAs(key, schema)`, `cache.get(key, schema)` and `restore(queryClient, { schemaFor })`. A stored result that is not JSON or fails its schema is deleted and counts as nothing stored. The schema's output is the query's data, so `JsonSafe` is gone and a coercing schema can return a `Date`.
- 90c0d46: New package: a TanStack Query persister on @opfs-lsm/kv. A query starts from its last result, scoped to a version and an owner, while it fetches the current one.
