---
"@opfs-lsm/tanstack-db": patch
---

An on-demand load reads a unique index only when its `where` pins each field of the index to a value or bounds it, as docstore's own query does. Before, it read any unique index and missed the documents without one of its fields: with a unique index on `["org", "email"]`, `eq(org, 1)` and `orderBy(org).limit(10)` skipped a document with no `email`. Documents no longer need every field of a unique index.
