---
"@opfs-lsm/docstore": minor
---

A snapshot lists the declared indexes it can read: `snap.indexes`, by name, leaves out one that is building, failed, or redefined by a newer schema. A read planned over it does not meet an index read that throws.
