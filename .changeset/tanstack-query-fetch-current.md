---
"@opfs-lsm/tanstack-query": patch
---

`fetchCurrent` never returns a stored result. When the query shows one, or its first fetch is about to, `fetchCurrent` waits for the refetch, whatever the `staleTime`. It rejects with a `CancelledError` when that refetch is cancelled.
