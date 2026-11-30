---
"@opfs-lsm/yjs": patch
"@opfs-lsm/automerge": patch
---

yjs: `destroy()` stores a pending update on a doc over 8 MiB. automerge: `loadRange([])` and `removeRange([])` stay within automerge's keys on a shared db.
