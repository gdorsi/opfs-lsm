---
"@opfs-lsm/kv": minor
"@opfs-lsm/docstore": patch
---

`count` and `offset` no longer step through every entry. In the LinearLite example with 100,000 issues, a count of the whole list takes 0.08 ms where it took 3.8, and its last page 0.24 ms where it took 4.8. In a fresh tab they take 0.8 ms where they took 7.7, and 1.5 where they took 10.6, because a tab no longer reads the blocks it counts past.

The manifest format is now version 8. A database written by an earlier version refuses to open with `CorruptDatabaseError`. Call `destroyDb` and open it again.
