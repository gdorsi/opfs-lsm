---
"@opfs-lsm/kv": minor
"@opfs-lsm/docstore": patch
---

`count` and `offset` no longer step through every entry. In the LinearLite example with 100,000 issues, a count of the whole list takes 0.09 ms where it took 4.1, and its last page 0.36 ms where it took 6.0. In a fresh tab they take 0.6 ms where they took 8.7, and 2.8 where they took 13.6, because a tab no longer reads the blocks it counts past.

The manifest format is now version 8. A database written by an earlier version refuses to open with `CorruptDatabaseError`. Call `destroyDb` and open it again.
