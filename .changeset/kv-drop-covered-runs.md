---
"@opfs-lsm/kv": patch
---

kv: a range delete gives back the space of every SST file it covers whole without reading it. `db.batch((tx) => tx.deleteRange({}))` on a flushed database now frees every file at the next compaction, where it read and rewrote each one before. A file the delete covers in part is still rewritten.
