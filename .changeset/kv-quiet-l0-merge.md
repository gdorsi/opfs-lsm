---
"@opfs-lsm/kv": patch
---

A database that has been quiet for 2 seconds merges its newest runs once there are two of them, where it waited for four. Reads after a burst of writes check fewer files, and a list that a bulk delete emptied no longer steps over the deleted rows.
