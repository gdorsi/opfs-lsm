---
"@opfs-lsm/kv": minor
---

`@opfs-lsm/kv/tuple` exports only `encodeTuple`, `decodeTuple` and `tupleBounds`. `skipTuple`, `stringPrefixBounds` and `asciiAt` move to `@opfs-lsm/kv/internal`, which `@opfs-lsm/docstore` imports and apps should not. `Db` no longer has `writerId`, the id that tells one handle's BroadcastChannel rows from another's. An app that read `db.writerId` or called one of the moved helpers has no public replacement.
