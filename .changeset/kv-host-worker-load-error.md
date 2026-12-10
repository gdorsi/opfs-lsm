---
"@opfs-lsm/kv": patch
---

A host worker that fails to load, after a deploy removed its chunk, offline or under a Content-Security-Policy, no longer leaves calls pending forever. Its flushes and the repair an open needs reject with `StorageUnavailableError`, and writes past the memtable limit go on.
