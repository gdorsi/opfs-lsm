---
"@opfs-lsm/docstore": patch
---

A rows query whose bound makes a key of exactly 8 KiB reads like any other. A `by` field deeper than four segments throws `DocStoreError` `"schema"` at runtime, as the types already refused it.
