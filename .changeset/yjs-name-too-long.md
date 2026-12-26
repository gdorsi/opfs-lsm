---
"@opfs-lsm/yjs": minor
---

`new KvPersistence` throws `ConstraintError` for a document name over 8,177 UTF-8 bytes, as it already threw for a name with a lone surrogate. Before, `whenSynced` rejected, and the persistence still listened to the doc and kept every update it could not store.
