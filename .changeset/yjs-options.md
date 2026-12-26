---
"@opfs-lsm/yjs": minor
---

`KvPersistence` takes its settings as one object, typed `KvPersistenceOptions`: `new KvPersistence(db, name, doc, { trimSize, trimDelayMs })`. `trimSize` was the fourth argument itself, and `trimDelayMs` a field to set after the constructor.
