---
"@opfs-lsm/tanstack-query": patch
---

Coalesce concurrent persister and `get` reads into one IndexedDB transaction, overlap opening IndexedDB with scope hashing, skip redundant hashing on identical `scope()` calls, delete other-version entries in `sweep` with two key-range deletes (200 ms → 14 ms for 1,000 stale entries in Chrome), and commit readwrite transactions early with relaxed durability.
