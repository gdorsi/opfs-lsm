---
"@opfs-lsm/kv": patch
---

The error of a batch over 8 MiB now says that each op counts 256 bytes. A batch of many small puts reaches the limit with far less than 8 MiB of data.
