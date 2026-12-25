---
"@opfs-lsm/kv": patch
---

Opening a large database no longer waits for each of its run files to open. A file opens at its first read, or in the background after the open. In a fresh tab with 200,000 documents, `openDb` and the first query took 20 ms instead of 28 ms. If a run file is missing, which only corruption causes, `openDb` now resolves and the reads that need the file reject with `CorruptDatabaseError`.
