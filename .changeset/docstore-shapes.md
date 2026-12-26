---
"@opfs-lsm/docstore": minor
"@opfs-lsm/tanstack-db": patch
---

`IndexInfo` is a union on `kind`: only a text index has `text`, and it is never `unique`. `DocChange` is a union on `deleted`: check `deleted` and TypeScript knows whether `doc` is there, with no `!`. Code that no longer compiles: reading `text` before a check of `kind`, an `interface` or a `class` built on `DocChange`, and either type built from a plain `boolean`.

A write that an index cannot hold says what is wrong: `"todos.byDue": due (not a scalar)`, where it said `(scalar)`. A `where` with both `gt` and `gte` says `gt and gte together`, where it said `gt and gte`. The error codes are the same.
