---
"@opfs-lsm/kv": patch
---

The main-thread bundle shrinks by about 800 gzip bytes, to 19.94 kB, by dropping code that only tests or the SharedWorker needed and checks that a CRC already covers. Four behaviors change. `openDb` now asks the SharedWorker to judge any manifest numbered past the recorded one instead of reading it itself, so an open waits on the SharedWorker while a flush is recording its manifest, and after a crash that left one until the next flush removes it. A WAL row that is cut short or not bytes is no longer reported as `corrupt wal row` (an op of an unknown type still is), since IndexedDB keeps each row whole. A manifest whose head CRC matches is trusted field by field, so an encoder bug there, such as a seq past 2^53 - 1 or a leveled run with no key range, surfaces as a `RangeError` or a wrong value instead of `CorruptDatabaseError`. The iterator `range()` returns has no `throw()` method; `return()` still ends a scan and frees what it holds.
