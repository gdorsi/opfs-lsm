---
"@opfs-lsm/docstore": minor
---

A document can be up to 64 MiB, as a kv value can now. `changes()` reports the write of a document over 1 MiB as an append with the document, read from a snapshot in the turn the kv event arrives. When another record landed before that snapshot, it sends a gap for that write and the listener reads again.
