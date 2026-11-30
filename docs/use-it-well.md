# Use it well

kv is fastest when it reads local data and writes in batches. These rules help your app do both, and keep one tab from losing the writes of another.

## Open one database for the whole app

Each database name gets its own SharedWorker and its own files, so a second database costs a second open. The packages keep their keys apart, so they can share one database. Pass the same `db` to every package. A docstore opened by name holds its kv handle as `store.db`, to pass to the others.

Closing an Automerge storage also closes its database, so close that storage last.

## Write in batches

Each write waits for an IndexedDB commit before its promise resolves with the ack. A loop that awaits one `put` per row commits one transaction per row, and writes no faster than IndexedDB. Put the rows of one change in one call instead. They share one transaction, and they commit together or not at all.

- In kv, call `db.batch((tx) => { ... })`.
- In docstore, call `collection.putMany(docs)`.
- In TanStack DB, pass an array to `collection.insert(rows)`.

A batch is at most 8 MiB, so split a large import into several batches. A value over 1 MiB does not count toward it: kv stores it apart, up to 64 MiB a value.

## Change a value in one step

To change a value based on what is stored, read and write it in one call: `db.update` in kv, `collection.modify` in docstore, or `collection.utils.transact` in TanStack DB. Another tab can write between a `get` and a later `put`, and the `put` then overwrites that write. A TanStack DB `update` stores the whole row as this tab holds it, so the last tab to write wins.

## Follow changes instead of reading again

In docstore, [`watch`](../packages/docstore/README.md#live-queries) keeps the result of a query up to date from the writes of every tab. For anything else, `changes` reports every write from every tab, in order: update your UI from its events, and read again on a `gap` event. The docstore [Changes](../packages/docstore/README.md#changes) section shows how to load a snapshot and follow it without missing a write.

A tab sees the write of another tab a moment after its ack. To wait for every write acked so far, call `db.sync()`.

The TanStack DB adapter applies the writes of other tabs for you. The Yjs adapter loads a document only once, so add a Yjs provider that syncs open tabs.

## Read related values from one snapshot

When a screen shows values that must agree, such as a page of rows and their total, read them in one `view`. Another write can commit between two separate reads, so each can see a different state. `db.view` in kv and `collection.view` in docstore read a snapshot that later writes do not change.

## Query through an index

docstore reads through the indexes you declare in its schema. Declare one for each query a screen runs: [`explain`](../packages/docstore/README.md#the-index-a-query-reads) shows the index a query reads, and whether it has to filter or sort.

With TanStack DB, open a large collection with `syncMode: "on-demand"`. The default, `"eager"`, loads every row when the collection opens. On demand, a live query loads only its own rows, through the docstore index whose leading fields the query pins with `eq` or `inArray`. With no index that fits, the load reads every document.

## Free space when the storage is full

kv never deletes a row on its own. If your data can grow without limit, such as a cache of server data, free space in an `onStorageFull` handler, which kv calls when the browser refuses a write. The kv [Storage quota](../packages/kv/README.md#storage-quota) section shows how.
