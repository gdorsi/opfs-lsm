---
"@opfs-lsm/docstore": patch
---

A backfill no longer marks an index ready or failed in a database that another handle emptied with `db.batch((tx) => tx.deleteRange({}))` while the backfill ran. The catalog now carries a lineage, so its format is 6, and a database with a format 5 catalog does not open.
