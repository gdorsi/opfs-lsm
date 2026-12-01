---
"@opfs-lsm/kv": minor
---

New: `preloadEngine()` starts loading the wasm engine before `openDb`, so a page can fetch and compile it while it renders. `openDb` reuses the load. It rejects with `StorageUnavailableError` when the module does not load, and a dropped promise reports no unhandled rejection. `ensureEngine` is gone from `@opfs-lsm/kv/testing`: call `preloadEngine` instead.
