---
"@opfs-lsm/docstore": minor
---

`DocStore` no longer has `whenIdle()`. `openDocStore` already waits for the indexes the schema declares, so an app has nothing to wait for.

A change from `changes()` no longer has `before(index)`, and `DocChange` and `CollectionChange` take only the document type: `CollectionChange<Todo>`, not `CollectionChange<Todo, Indexes>`. Live queries still use the entries before a change internally.

`Plan`, which `explain()` returns, says `index` and `each` only when `kind` is `"index"`, so checking `kind` gives the index name as a `string`.
