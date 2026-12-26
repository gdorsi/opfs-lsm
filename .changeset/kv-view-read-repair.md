---
"@opfs-lsm/kv": patch
---

A read through `db.range` or `db.view` that finds a run file gone now has the host recover the database, as `get`, `getMany`, `count` and `update` do. When an older state still holds every write, the next `openDb` reads it. Before, every later open failed the same read.
