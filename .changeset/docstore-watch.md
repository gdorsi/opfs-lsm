---
"@opfs-lsm/docstore": minor
---

A query has `watch` and `watchCount`. `watch(next, error?)` hands `next` the documents after the first read, then each time they change, from this tab's writes and from other tabs'. `watchCount` does the same for the count. Both return the function that stops them. A watcher reads again only for a change that can alter its result, once per burst of writes, and a document that did not change is the same object as in the result before, so a keyed list redraws only the rows that changed. A count that a sorted index answers alone follows each change with no read. `error` gets what ended the watch: a `ClosedError` when kv closes, or the failure of a read.
