---
"@opfs-lsm/automerge": patch
---

`kvStorage` now returns a type with `close()` required, so `await storage.close()` closes the db without `?.`. The README's chunk limit now says 64 MiB, the most kv stores in one value.
