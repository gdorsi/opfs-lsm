---
"@opfs-lsm/docstore": minor
"@opfs-lsm/tanstack-db": patch
---

`IndexInfo` is a union on `kind`: only a text index has `text`, and it is never `unique`. `DocChange` is a union on `deleted`: check `deleted` and TypeScript knows whether `doc` is there, with no `!`.

A write that an index cannot hold says what is wrong: `"todos.byDue": due (not a scalar)`, where it said `(scalar)`. The error codes are the same.
