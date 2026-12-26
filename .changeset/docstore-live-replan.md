---
"@opfs-lsm/docstore": patch
---

`watch` and `watchCount` go on when a newer schema in another tab drops or redefines the index they read through. They ended with `DocStoreError "schema"`. A `docs()` or `count()` that is still waiting to read when the schema changes no longer rejects either.
