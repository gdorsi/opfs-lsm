---
"@opfs-lsm/kv": patch
---

Internal cleanup with no behavior change: a large put bound for a run file is a kind of its own, not a put with a flag. The bytes on disk are the same.
