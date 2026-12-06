---
"@opfs-lsm/kv": minor
---

Writes a tab issues in one turn now share WAL records: a commit group packs their batches into records of up to 63 KiB. A database written in a burst, as a Yjs document persisted at once, opens as fast as one written in a few batches. `put`, `delete` and `batch` resolve with the seq of the record that holds them, which the writes issued with them can share, and one `changes()` event carries the ops of the whole record. An `update`, and a batch with a value over 1 MiB, keep a record of their own.
