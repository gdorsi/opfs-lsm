---
"@opfs-lsm/tanstack-query": patch
---

A query read again after `scope()` moved to another owner or version, with no `scope(undefined)` between, is listed for its page again, so the next visit preloads it. Setting the same scope again keeps the page lists.
