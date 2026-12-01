---
"@opfs-lsm/tanstack-db": patch
---

An on-demand load plans over the indexes its snapshot can read. When the index it would pick is building or failed, it reads the next index that fits, where it read every document before. It reads every document only when no readable index fits.
