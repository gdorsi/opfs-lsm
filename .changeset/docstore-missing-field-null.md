---
"@opfs-lsm/docstore": minor
---

A sorted index that is not unique, and a text index, read a field a document lacks as `null`, so each holds every document of its collection. Before, a document without a field of `by`, or without the text field, had no entry. A unique index still holds only the documents that have every field of `by`, and a multi index still has no entry for an empty or missing array. Whether a document is in an index is now decided before its values are checked: a unique index no longer refuses a document for a value it cannot hold when another field of `by` is missing.

The stored catalog format is now 5. A database written by an earlier version fails to open with `DocStoreError` `"schema"`, so open a new database name after you upgrade.
