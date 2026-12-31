---
"@opfs-lsm/kv": patch
---

A large sync finishes sooner. While new runs keep coming, compaction merges them with each other instead of rewriting a whole level for a few of them. A load of 200,000 tracker issues runs 1.6 times as fast, and compaction writes half the bytes. A database of up to 40 MiB is laid out as before. A larger one from an earlier version opens as it is, and its data moves to the new levels once. Above about 1 GB, new writes stay in the WAL while it moves, for seconds to a minute.
