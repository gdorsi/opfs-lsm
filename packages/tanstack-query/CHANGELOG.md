# @opfs-lsm/tanstack-query

## 0.7.0

### Minor Changes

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
- 21d7ec4: A query read again after `scope()` moved to another owner or version, with no `scope(undefined)` between, is listed for its page again, so the next visit preloads it. Setting the same scope again keeps the page lists.

## 0.6.0

### Minor Changes

- e95f3e9: The persister stores in IndexedDB, read from the main thread, instead of `@opfs-lsm/kv`: no worker, no WebAssembly, and `@opfs-lsm/kv` is no longer a dependency. The `openDb` option is gone, `name` is optional, and `maxResults` caps the stored results. A new `@opfs-lsm/tanstack-query/preload` entry exports `preload` and `restore`, which put a page's stored results in the `QueryClient` before the first render. Sign-out writes a new epoch, so no tab's write lands after it. Every persisted query passes a Standard Schema (zod, valibot, ArkType) that checks a stored result when it is read back: `cache.persister(schema)`, `cache.persisterAs(key, schema)`, `cache.get(key, schema)` and `restore(queryClient, { schemaFor })`. A stored result that is not JSON or fails its schema is deleted and counts as nothing stored. The schema's output is the query's data, so `JsonSafe` is gone and a coercing schema can return a `Date`.
- 90c0d46: New package: a TanStack Query persister on @opfs-lsm/kv. A query starts from its last result, scoped to a version and an owner, while it fetches the current one.
