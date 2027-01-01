---
"@opfs-lsm/kv": minor
"@opfs-lsm/docstore": patch
---

`count` and `offset` no longer step through every entry. In the LinearLite example with 100,000 issues, a count of the whole list takes 0.09 ms where it took 4.9, and its last page 0.42 ms where it took 7.2. In a fresh tab they take 0.7 ms where they took 11.6, and 2.5 where they took 19.5, because a tab no longer reads the blocks it counts past.

The manifest format is now version 8. A database written by an earlier version refuses to open with `CorruptDatabaseError`. Call `destroyDb` and open it again.
