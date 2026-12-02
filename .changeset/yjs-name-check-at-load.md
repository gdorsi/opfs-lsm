---
"@opfs-lsm/yjs": patch
---

yjs: a document name too long for a 12-byte key suffix rejects `whenSynced`, instead of loading and refusing its first write.
