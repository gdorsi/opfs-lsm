---
"@opfs-lsm/docstore": minor
---

`DocStore` no longer has `whenIdle()`. `openDocStore` already waits for the indexes the schema declares, so an app has nothing to wait for.
