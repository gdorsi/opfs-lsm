---
"@opfs-lsm/tanstack-query": patch
---

The request behind a stored result answers at most one fetch. It could stay on the query and answer a later one, over a newer result. It also no longer lands on a query that was removed, or reset and left empty, after it showed the stored result, or whose fetch was cancelled before it did. The refetch of a stored result no longer depends on the `notifyManager` scheduler: under a synchronous or microtask one, a query kept the stored result.
