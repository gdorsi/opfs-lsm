---
"@opfs-lsm/tanstack-query": patch
---

A fetch never returns the answer of an earlier request. The request behind a stored result could stay on the query and answer a later fetch, over a newer result. It also no longer replaces a newer result when its fetch was cancelled. The refetch of a stored result now starts as soon as the query holds it, so it also runs under a synchronous or microtask `notifyManager` scheduler, where a query kept the stored result.
