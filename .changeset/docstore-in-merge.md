---
"@opfs-lsm/docstore": patch
---

A query with a list in `eq` reads all its ranges at once and merges them in one pass, so a block one range misses no longer holds up the others.
