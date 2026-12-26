---
"@opfs-lsm/kv": patch
---

A tab no longer sorts the rows of a write until a read asks for keys near them. docstore gains most, because most rows of its writes are index entries that nothing reads before a flush. In a tracker with 20,000 issues, batches that arrive from a sync apply 13 to 15% faster and the whole load takes 10% less time. A list read again between those batches takes about 0.05 ms longer. An app that writes many megabytes as fast as it can reaches `memtableBytes` sooner, and one write then waits for a flush. A higher `memtableBytes` avoids the wait.
