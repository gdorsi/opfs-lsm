---
"@opfs-lsm/kv": patch
"@opfs-lsm/docstore": patch
---

kv no longer exports the `ChangeKind` type; use `ChangeEvent["kind"]`. In docstore, an id bound longer than a key can be now reads like any other bound instead of throwing `ConstraintError`.
