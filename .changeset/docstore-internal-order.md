---
"@opfs-lsm/docstore": patch
"@opfs-lsm/tanstack-db": patch
---

docstore: `@opfs-lsm/docstore/internal` exports the index order, the path reader, the id check and the query string limit. tanstack-db uses them instead of its own copies.
