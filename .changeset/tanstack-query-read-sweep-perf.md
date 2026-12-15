---
"@opfs-lsm/tanstack-query": minor
---

Store the scope key directly as `JSON.stringify([version, owner])` instead of hashing with `crypto.subtle.digest`: `scope()` is now synchronous, works without `crypto.subtle`, and trims the bundle. Also coalesce concurrent persister and `get` reads into one IndexedDB transaction, delete other-version entries in `sweep` with two key-range deletes, and commit readwrite transactions early with relaxed durability.
