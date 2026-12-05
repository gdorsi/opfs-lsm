---
"@opfs-lsm/tanstack-query": minor
---

The persister stores in IndexedDB, read from the main thread, instead of `@opfs-lsm/kv`: no worker, no WebAssembly, and `@opfs-lsm/kv` is no longer a dependency. The `openDb` option is gone, `name` is optional, and `maxResults` caps the stored results. A new `@opfs-lsm/tanstack-query/preload` entry exports `preload` and `restore`, which put a page's stored results in the `QueryClient` before the first render. Sign-out writes a new epoch, so no tab's write lands after it.
