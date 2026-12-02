---
"@opfs-lsm/kv": patch
---

A range delete that covers whole stored runs now gives their disk space back once the database goes quiet, with no other write after it, even if its tab closes before then. Before, it counted 32 bytes toward the ingest trigger, so on a quiet database it never reached a manifest, and compaction kept those runs and the large values they refer to. 2 s after the database goes quiet, the host now also counts the runs that a waiting range delete covers whole toward the same eighth of `maxWalBytes`. A run counts its bytes and 128 KiB for each large value it refers to. Range deletes add up until a flush. The host also counts the range deletes a tab left in the log when the database opens again. A range delete over an empty range, or over only part of a run, flushes no sooner than before, and after a failed flush the host still waits for another `maxWalBytes` of writes.
