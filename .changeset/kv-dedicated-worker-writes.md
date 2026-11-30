---
"@opfs-lsm/kv": minor
---

The host in a dedicated Worker now writes run files, so it flushes, compacts and keeps a reserve as the SharedWorker's host does. It runs wherever the page has no SharedWorker: in Samsung Internet, in Android WebView, in Chrome on Android before 148, and for an `openDb` called inside a dedicated WebWorker. The WAL there no longer grows with every write. Each handle starts a host of its own, and the hosts of one database share one reserve, whose size is the largest `reserveBytes` of the tabs open. A refused write calls one tab's `onStorageFull` once, whichever host it hit. A flush that waits for compaction, as the one `dangerousDestroy` ends with, no longer waits as long as the tabs of several hosts keep writing. The worker grows by 0.4 kB brotli.
