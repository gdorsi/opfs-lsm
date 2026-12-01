---
"@opfs-lsm/kv": patch
---

The input files of a compaction now leave the disk once every tab reads its outputs. They used to stay until the next flush, so a database that went quiet after a compaction kept them, which can double its size on disk. A tab that closes a run file now asks its host to sweep, and the sweep removes the file once no other tab holds it.
