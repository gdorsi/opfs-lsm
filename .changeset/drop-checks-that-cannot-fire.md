---
"@opfs-lsm/kv": patch
"@opfs-lsm/docstore": patch
"@opfs-lsm/automerge": patch
---

Smaller bundles, from checks that could not fire or that another layer repeats. kv's main-thread chunk is 158 gzip bytes smaller and its SharedWorker chunk 195. The docstore chunk is 353 gzip bytes smaller, and the automerge adapter 111. Four behaviors change. kv reports a block whose record starts past the block's end as `sst record OOB`, no longer as `sst truncated`, with the same `CorruptDatabaseError`. The SharedWorker takes a database name as `openDb` checked it. docstore trusts the catalog and the documents it stored: a catalog or a value that another program wrote under docstore's keys throws a `SyntaxError` or a `TypeError`, or is returned as it is, where it threw `CorruptDatabaseError`. A catalog of another format still throws `DocStoreError` `"schema"`. automerge refuses a key segment over 65,535 bytes as kv refuses any key over 8 KiB, with `ConstraintError` from the read or the write that uses it.
