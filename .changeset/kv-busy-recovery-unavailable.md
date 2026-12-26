---
"@opfs-lsm/kv": patch
---

`openDb` rejects with `StorageUnavailableError`, not `CorruptDatabaseError`, when another tab keeps writing while it recovers the database. Nothing is corrupt: retry `openDb`.
