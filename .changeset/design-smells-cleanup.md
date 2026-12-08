---
"@opfs-lsm/kv": patch
"@opfs-lsm/docstore": patch
---

kv no longer exports the `ChangeKind` type; use `ChangeEvent["kind"]`. docstore changes only internally.
