---
"@opfs-lsm/kv": patch
---

A quiet database now gives back the run files that its last compaction replaced. They used to stay until the next flush, which can double the size of the database on disk. The host sweeps again 2 s after the database goes quiet, whenever its last sweep left a file that a tab held open or found a tab loading a generation. A new host also sweeps once, so files that an earlier session left go without a write.
