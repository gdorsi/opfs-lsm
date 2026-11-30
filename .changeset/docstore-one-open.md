---
"@opfs-lsm/docstore": minor
---

`openDocStore` takes one options object, and opens kv itself: `openDocStore({ name: "app", version: 1, collections })`. The options also take kv's other open options. An app that already holds a kv handle passes it as `db` instead of `name`: `openDocStore({ db, version: 1, collections })`. A schema declared with `defineSchema` spreads in: `openDocStore({ name: "app", ...schema })`. A store has `db`, the kv handle to share with other packages, and `close()`, which closes kv when the store opened it and leaves a `db` the app passed open. When an open fails after it opened kv, it closes kv before it rejects. A `name` and a `db` together, or neither, reject with a `"schema"` error.

`openDocStore(kv, schema)` is gone: write `openDocStore({ db: kv, ...schema })`.
