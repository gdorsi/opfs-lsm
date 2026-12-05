# @opfs-lsm/tanstack-query

## 0.6.0

### Minor Changes

- e95f3e9: The persister stores in IndexedDB, read from the main thread, instead of `@opfs-lsm/kv`: no worker, no WebAssembly, and `@opfs-lsm/kv` is no longer a dependency. The `openDb` option is gone, `name` is optional, and `maxResults` caps the stored results. A new `@opfs-lsm/tanstack-query/preload` entry exports `preload` and `restore`, which put a page's stored results in the `QueryClient` before the first render. Sign-out writes a new epoch, so no tab's write lands after it. Every persisted query passes a Standard Schema (zod, valibot, ArkType) that checks a stored result when it is read back: `cache.persister(schema)`, `cache.persisterAs(key, schema)`, `cache.get(key, schema)` and `restore(queryClient, { schemaFor })`. A stored result that is not JSON or fails its schema is deleted and counts as nothing stored. The schema's output is the query's data, so `JsonSafe` is gone and a coercing schema can return a `Date`.
- 90c0d46: New package: a TanStack Query persister on @opfs-lsm/kv. A query starts from its last result, scoped to a version and an owner, while it fetches the current one.
