---
"@opfs-lsm/kv": minor
---

The `@opfs-lsm/kv/shared-worker` export is gone. `openDb` starts the worker itself and takes no worker URL, so an app had no use for it.
