---
"@opfs-lsm/kv": patch
---

A quiet database now gives back the run files that its last compaction replaced. They used to stay until the next flush, which can double the size of the database on disk. Each host sweeps 2 s after the database goes quiet, until one of its sweeps leaves no such file, whichever host compacted. A host also sweeps once when its first tab opens the database, so files that an earlier session left go without a write.
