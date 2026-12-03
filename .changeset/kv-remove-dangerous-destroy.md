---
"@opfs-lsm/kv": minor
---

Remove `db.dangerousDestroy()`. To empty a database and keep it, write `await db.batch((tx) => tx.deleteRange({}))`: one ordinary write that every tab follows. Other handles see it as one `append` change event carrying a `deleteRange` op, where they used to see a `gap`, and they apply it as soon as they hear it instead of at their next `sync`. Compaction drops the run files it covers without reading them, and a quiet database flushes and compacts it on its own, so the space comes back within seconds and large values after their 60 s grace period. In a browser where the host can write no file, a range delete frees no space: `destroyDb(name)` does, and it still removes the database and closes every handle on it.
