---
"@opfs-lsm/automerge": minor
---

`kvStorage(db)` no longer closes `db`. `repo.shutdown()` closed it through the adapter, so a docstore or a yjs persistence on the same db failed with `ClosedError`. Call `await db.close()` after `await repo.shutdown()`. The adapter has no `close` any more. The README's chunk limit now says 64 MiB, the most kv stores in one value.
