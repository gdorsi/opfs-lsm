---
"@opfs-lsm/tanstack-query": minor
---

`fetchCurrent` never returns a stored result. When the query shows one, or its first fetch is about to, `fetchCurrent` waits for the refetch, whatever the `staleTime`. It rejects with a `CancelledError` when the refetch of a stored or invalidated result is cancelled. The package now needs `@tanstack/query-core` 5.85.3 or later.
