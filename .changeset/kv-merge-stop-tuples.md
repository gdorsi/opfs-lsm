---
"@opfs-lsm/kv": patch
---

Compaction reads the merge session's demands as one flat array instead of an object per demand, so the SharedWorker chunk is smaller. No behavior change.
