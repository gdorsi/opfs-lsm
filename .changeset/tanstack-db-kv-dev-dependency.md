---
"@opfs-lsm/tanstack-db": patch
---

`@opfs-lsm/kv` is now a dev dependency: the adapter imports only `@opfs-lsm/docstore`. An app that calls `openDb` lists `@opfs-lsm/kv` itself.
