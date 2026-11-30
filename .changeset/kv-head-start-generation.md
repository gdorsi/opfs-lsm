---
"@opfs-lsm/kv": patch
---

An open now takes the run files it opened ahead of IndexedDB only for the generation IndexedDB records. A manifest no flush recorded can list a run path that a later flush of the same records writes again, and a file opened before that rejects reads with `NotReadableError` in Chrome.
