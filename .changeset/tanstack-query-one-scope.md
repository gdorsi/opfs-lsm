---
"@opfs-lsm/tanstack-query": minor
---

`persister`, `persisterAs` and `get` take their data type from the schema's output as `StandardSchemaV1<unknown, T>`. A call that passes a type argument now names the data, `get<Dashboard>(key, schema)`, not the schema. A call that picks one of two schemas at run time needs that argument.

The scope and the page lists share one localStorage entry, `<name>.pages`. Nothing reads an old `<name>.dir` entry any more, and a page list from an earlier version counts as empty, so the first visit after the upgrade preloads nothing. The main entry is 95 bytes smaller (brotli).
