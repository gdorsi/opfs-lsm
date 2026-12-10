---
"@opfs-lsm/yjs": minor
---

`KvPersistence.loadedUpdates` is gone. To see how many updates a doc has stored, count the kv entries under its prefix: `db.count(prefixBound(prefix))`, where the prefix is `y`, the name's UTF-8 length as a u16, then the name.
