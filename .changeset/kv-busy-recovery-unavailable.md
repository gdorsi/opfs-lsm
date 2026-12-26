---
"@opfs-lsm/kv": patch
---

`openDb` and reads reject with `CorruptDatabaseError` only when kv checked the files and found the database corrupt. When another tab keeps writing during the check, or the host worker failed, they reject with `StorageUnavailableError`: retry `openDb`. A read whose check failed for another reason rejects with that error, such as `StorageFullError`. The next failed read checks again.
