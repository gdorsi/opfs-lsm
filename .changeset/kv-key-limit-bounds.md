---
"@opfs-lsm/kv": patch
---

`tupleBounds` of a key at the 8 KiB limit now reads and deletes that key. A `valueContains` that is not an array of `Uint8Array` rejects with `ConstraintError`, before and after a flush.
