---
"@opfs-lsm/tanstack-query": patch
---

A fetch never returns the answer of an earlier request. The request behind a stored result could stay on the query and answer a later fetch, over a newer result. It also no longer lands on a query that was cancelled, reset or removed as it showed the stored result. The refetch of a stored result no longer depends on the `notifyManager` scheduler: under a synchronous or microtask one, a query kept the stored result.
