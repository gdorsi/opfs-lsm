---
"@opfs-lsm/kv": patch
---

The host of a database now sets its own flush limit, compaction memory and reserve size. Tabs no longer pass theirs, and the `reserveAsks` record and the `opfs-lsm-reserve/` Web Locks are gone. `openDb` behaves as before.

In `@opfs-lsm/kv/testing`, `openHarnessDb` takes `maxWalBytes`, `compactionMemoryBytes` and `reserveBytes` only when it starts the host. With `ingest`, pass them to `new MeteredHost(fs, { maxWalBytes })`.
