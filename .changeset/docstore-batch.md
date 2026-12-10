---
"@opfs-lsm/docstore": minor
---

`store.batch(body)` writes to several collections in one kv transaction: every write lands or none does. `body` names one `putMany`, `modifyMany` or `deleteMany` per collection. Each collection's `changes()` feed still gets only its own documents.
