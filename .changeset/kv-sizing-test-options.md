---
"@opfs-lsm/kv": minor
---

kv: `openDb` no longer takes `memtableBytes`, `compactionMemoryBytes` or `reserveBytes`. A tab now always holds at most 16 MiB of unflushed rows, the SharedWorker budgets 32 MiB to flush and compact, and the reserve file holds 24 MiB, the defaults they had. An app that passed one of them drops it from its `openDb` call. Tests and benches pass them to `openDbWith` or `openHarnessDb` of `@opfs-lsm/kv/testing`. `cacheBytes` stays.
