---
"@opfs-lsm/kv": patch
---

Opening a database no longer waits for each of its run files to open. A file opens at its first read, or in the background after the open. The gain grows with the number of files: with over 120 of them, `openDb` and the first query took 21 ms instead of 30 ms in a fresh tab, and with about ten nothing changed. If a run file is missing, which only corruption causes, `openDb` now resolves and the reads that need the file reject with `CorruptDatabaseError`.
