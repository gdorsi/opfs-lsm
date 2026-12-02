---
"@opfs-lsm/kv": patch
"@opfs-lsm/docstore": patch
"@opfs-lsm/yjs": patch
---

kv: `@opfs-lsm/kv/internal` exports the key and batch limits. docstore and yjs use them instead of their own copies.
