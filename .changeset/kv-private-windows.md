---
"@opfs-lsm/kv": minor
---

`openDb` now opens in a private window of Safari or Firefox, which refuse OPFS while IndexedDB works: `getDirectory()` rejects there with `UnknownError` or `SecurityError`. The database opens on the IndexedDB WAL alone, as with a host that cannot write files: nothing flushes, each tab holds the rows in memory, each open replays the WAL, and the browser deletes the rows when the window closes. `dangerousDestroy` and `destroyDb` work there too. Where OPFS is refused, a database whose IndexedDB records flushed files still rejects with `StorageUnavailableError`, and nothing in it changes.
