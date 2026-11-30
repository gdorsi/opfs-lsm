---
"@opfs-lsm/tanstack-db": patch
---

On-demand loads no longer reject when an index failed its backfill or still builds, and accept `limit(Infinity)`.
