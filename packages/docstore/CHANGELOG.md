# @opfs-lsm/docstore

## 0.7.0

### Minor Changes

- 5a8ea84: `store.batch(body)` writes to several collections in one kv transaction: every write lands or none does. `body` names one `putMany`, `modifyMany` or `deleteMany` per collection. Each collection's `changes()` feed still gets only its own documents.
- 4fd342c: `DocStore` no longer has `whenIdle()`. `openDocStore` already waits for the indexes the schema declares, so an app has nothing to wait for.
  
  A change from `changes()` no longer has `before(index)`, and `DocChange` and `CollectionChange` take only the document type: `CollectionChange<Todo>`, not `CollectionChange<Todo, Indexes>`. Live queries still use the entries before a change internally.
  
  `Plan`, which `explain()` returns, says `index` and `each` only when `kind` is `"index"`, so checking `kind` gives the index name as a `string`.
- 4c82276: `IndexInfo` is a union on `kind`: only a text index has `text`, and it is never `unique`. `DocChange` is a union on `deleted`: check `deleted` and TypeScript knows whether `doc` is there, with no `!`. Code that no longer compiles: reading `text` before a check of `kind`, an `interface` or a `class` built on `DocChange`, and either type built from a plain `boolean`.
  
  A write that an index cannot hold says what is wrong: `"todos.byDue": due (not a scalar)`, where it said `(scalar)`. A `where` with both `gt` and `gte` says `gt and gte together`, where it said `gt and gte`. The error codes are the same.

### Patch Changes

- 50faa8e: kv no longer exports the `ChangeKind` type; use `ChangeEvent["kind"]`. docstore changes only internally.
- 24b8191: A backfill no longer marks an index ready or failed in a database that another handle emptied with `db.batch((tx) => tx.deleteRange({}))` while the backfill ran. The catalog now carries a lineage, so its format is 6, and a database with a format 5 catalog does not open.
- c98f873: Internal cleanup with no behavior change. The `query` and `document` error codes now say what each covers.
- 7a66dbb: `watch` and `watchCount` go on when a newer schema in another tab drops or redefines the index they read through. They ended with `DocStoreError "schema"`. A `docs()` or `count()` that is still waiting to read when the schema changes no longer rejects either.
- 91af485: Reduce the bundle size of `@opfs-lsm/docstore`: the catalog compares index definitions with the JSON equality that live queries already use.
- 93b1295: `count` and `offset` no longer step through every entry. In the LinearLite example with 100,000 issues, a count of the whole list takes 0.09 ms where it took 4.9, and its last page 0.42 ms where it took 7.2. In a fresh tab they take 0.7 ms where they took 11.6, and 2.5 where they took 19.5, because a tab no longer reads the blocks it counts past.
  
  The manifest format is now version 8. A database written by an earlier version refuses to open with `CorruptDatabaseError`. Call `destroyDb` and open it again.
- 4703859: Reduce bundle sizes of `@opfs-lsm/kv` (main thread, SharedWorker, ReadWorker, and wasm engine) and `@opfs-lsm/docstore` by optimizing cold wasm paths and key/varint helpers, converting internal classes and records to `#private` fields, closures, and compact tuples, and deduplicating hot and cold code paths.
- Updated dependencies [50faa8e]
- Updated dependencies [7b42bea]
- Updated dependencies [a1a7163]
- Updated dependencies [3e016c8]
- Updated dependencies [93b1295]
- Updated dependencies [8651851]
- Updated dependencies [38cdb86]
- Updated dependencies [29c6bef]
- Updated dependencies [9dc69c6]
- Updated dependencies [d27cb9e]
- Updated dependencies [ee57751]
- Updated dependencies [3cf7fcf]
- Updated dependencies [db5eb23]
- Updated dependencies [81d46a4]
- Updated dependencies [bc77527]
- Updated dependencies [c67dec1]
- Updated dependencies [10e8a63]
- Updated dependencies [d8aaa3e]
- Updated dependencies [5f16221]
- Updated dependencies [f2ddc1e]
- Updated dependencies [8b94007]
- Updated dependencies [8932d6e]
- Updated dependencies [b766a4c]
- Updated dependencies [a69e290]
- Updated dependencies [4703859]
  - @opfs-lsm/kv@0.7.0

## 0.6.0

### Patch Changes

- 7ba06ed: docstore: `@opfs-lsm/docstore/internal` exports the index order, the path reader, the id check and the query string limit. tanstack-db uses them instead of its own copies.
- @opfs-lsm/kv@0.6.0

## 0.5.0

### Minor Changes

- ad9a8e3: Each change of `changes()` has `before(index)`: the entries the document had in that index before the write, as `queryEntries` gives them, or none when it did not exist or was not in the index. It comes from the index entries the write removed and added, which the kv record already holds, and from the document for an index the write left alone, so nothing is read and nothing more is stored. It works across tabs. It takes a sorted or multi index that is not unique and includes no field. `DocChange` and `CollectionChange` take the collection's indexes as a second type parameter.
- dabe760: `clear` deletes the collection's documents and index entries with one kv range delete, in the transaction that updates the catalog, and keeps the collection's id. Removing an index, dropping a collection and a failed backfill delete their keys the same way, in the write that changes the catalog, so no background sweep is left to run and `whenIdle` waits only for backfills. A clear no longer uses up a collection id, so clearing often cannot run out of them. A backfill of a cleared collection stops at its next chunk, since the clear marks its index ready. A cursor made before a `clear` now stays valid and resumes after its position, instead of throwing `"cursor"`; documents written since that sort at or before it are skipped. Like any kv range delete, a clear makes every tab rebuild its memtable once.
  
  The stored catalog format is now 3. A database written by an earlier version fails to open with `DocStoreError` `"schema"`, so open a new database name after you upgrade.
- 9442fff: A document can be up to 64 MiB, as a kv value can now. `changes()` reports the write of a document over 1 MiB as an append with the document, read from a snapshot in the turn the kv event arrives. When another record landed before that snapshot, it sends a gap for that write and the listener reads again.
- 6e2c4c5: A `match` with no words, such as `""` or `" - "`, keeps every entry, as a query without `match` does. Before, it threw `DocStoreError` `"query"`, so a search box had to drop the option until the user typed a word.
- 77950b1: A sorted index that is not unique, and a text index, read a field a document lacks as `null`, so each holds every document of its collection. Before, a document without a field of `by`, or without the text field, had no entry. A unique index still holds only the documents that have every field of `by`, and a multi index still has no entry for an empty or missing array. Whether a document is in an index is now decided before its values are checked: a unique index no longer refuses a document for a value it cannot hold when another field of `by` is missing.
  
  The stored catalog format is now 5. A database written by an earlier version fails to open with `DocStoreError` `"schema"`, so open a new database name after you upgrade.
- 62b9b05: The stored catalog keeps each index as `indexes` describes it, with `kind` (`"sorted"`, `"multi"` or `"text"`), `by` as declared, `unique`, `text` and `include`. The declaration API and `IndexInfo` do not change.
  
  The stored catalog format is now 4. A database written by an earlier version fails to open with `DocStoreError` `"schema"`, so open a new database name after you upgrade.
- 9fbcc21: `openDocStore` takes one options object, and opens kv itself: `openDocStore({ name: "app", version: 1, collections })`. The options also take kv's other open options. An app that already holds a kv handle passes it as `db` instead of `name`: `openDocStore({ db, version: 1, collections })`. A schema declared with `defineSchema` spreads in: `openDocStore({ name: "app", ...schema })`. A store has `db`, the kv handle to share with other packages, and `close()`, which closes kv when the store opened it and leaves a `db` the app passed open. When an open fails after it opened kv, it closes kv before it rejects. A `name` and a `db` together, or neither, reject with a `"schema"` error.
  
  `openDocStore(kv, schema)` is gone: write `openDocStore({ db: kv, ...schema })`.
- 32d17bf: A query whose `index` is a union, such as a sort the user picks, type-checks when it suits every index in the union, with no cast. `queryEntries` on such a union returns a union of pages, so `fields` is typed only when every index in it declares `include`. Types only: nothing changes at runtime.
- 788b33d: A snapshot lists the declared indexes it can read: `snap.indexes`, by name, leaves out one that is building, failed, or redefined by a newer schema. A read planned over it does not meet an index read that throws.
- eeea983: A query has `watch` and `watchCount`. `watch(next, error?)` hands `next` the documents after the first read, then each time they change, from this tab's writes and from other tabs'. `watchCount` does the same for the count. Both return the function that stops them. A watcher reads again only for a change that can alter its result, once per burst of writes, and a document that did not change is the same object as in the result before, so a keyed list redraws only the rows that changed. A count that a sorted index answers alone follows each change with no read. `error` gets what ended the watch: a `ClosedError` when kv closes, or the failure of a read.
- 3937554: A collection has `where` and `orderBy`, which build a query that says what to read and leaves the index to docstore: `todos.where({ done: false, tags: "home" }).orderBy("createdAt", "desc").limit(50).docs()`. A condition is a value, a list of values, a range of one type (`gt`, `gte`, `lt`, `lte`), or `match` for the words of a string field. On an array field a value matches an element, and `null` matches a field that is `null` or missing. A query is immutable, and has `limit`, `offset`, `docs`, `first`, `count` and `explain`, which shows the index `docs` and `count` each read. It reads through the declared index that suits it, filters what the index cannot decide, and sorts when no index yields the order. An index also serves a query that gives no value to one of its first fields, when that field holds few values. On one collection handle, a count starts after the documents asked with it.
  
  The type of an index-addressed query, `Query<T, Ix>`, is now `IndexQuery<T, Ix>`. `Query<T>` is the new query.

### Patch Changes

- 5f2f45a: A rows query whose bound makes a key of exactly 8 KiB reads like any other. A `by` field deeper than four segments throws `DocStoreError` `"schema"` at runtime, as the types already refused it.
- 761d8cb: Every write of rows runs one plan inside kv's `update`. `modify` and `modifyMany` on a collection with a unique index read each row once, in the transaction that writes it, as they already did without one. They read a unique key only for a value that `fn`'s document did not hold before, with `tx.read`. While a unique index builds, a write to a document whose old value another document holds no longer throws `"unique"` unless it takes that value anew.
- 09bdfbe: A text index matches a Greek word whatever the case of its sigma. Text entries written before this release keep the final sigma, so write those documents again.
- 288fb5f: Smaller bundles, from checks that could not fire or that another layer repeats. kv's main-thread chunk is 158 gzip bytes smaller and its SharedWorker chunk 195. The docstore chunk is 353 gzip bytes smaller, and the automerge adapter 111. Four behaviors change. kv reports a block whose record starts past the block's end as `sst record OOB`, no longer as `sst truncated`, with the same `CorruptDatabaseError`. The SharedWorker takes a database name as `openDb` checked it. docstore trusts the catalog and the documents it stored: a catalog or a value that another program wrote under docstore's keys throws a `SyntaxError` or a `TypeError`, or is returned as it is, where it threw `CorruptDatabaseError`. A catalog of another format still throws `DocStoreError` `"schema"`. automerge refuses a key segment over 65,535 bytes as kv refuses any key over 8 KiB, with `ConstraintError` from the read or the write that uses it.
- fda08de: Smaller bundles and one less branch per change event, from checks that could not fire. kv after open is 39 brotli bytes smaller and docstore 41. No behavior changes. The run-file writer no longer checks for a write after `finish` or `abort`, or a second `finish`, which no caller makes. tanstack-db's eager sync no longer tests a phase that its change listener never sees.
- 2d61014: kv: `@opfs-lsm/kv/internal` exports the key and batch limits. docstore and yjs use them instead of their own copies.
- Updated dependencies [288fb5f]
- Updated dependencies [fda08de]
- Updated dependencies [45a4c54]
- Updated dependencies [3c85ba0]
- Updated dependencies [1f8a983]
- Updated dependencies [4495cb1]
- Updated dependencies [f3f2772]
- Updated dependencies [63a1f5a]
- Updated dependencies [2d61014]
- Updated dependencies [5f2f45a]
- Updated dependencies [9442fff]
- Updated dependencies [b1c0a34]
- Updated dependencies [c443397]
- Updated dependencies [147387f]
- Updated dependencies [1eeea4a]
- Updated dependencies [f8fb677]
- Updated dependencies [2196171]
- Updated dependencies [999222d]
- Updated dependencies [a887127]
- Updated dependencies [71f146f]
- Updated dependencies [901139c]
- Updated dependencies [082a174]
- Updated dependencies [219bc51]
- Updated dependencies [d41ba3d]
- Updated dependencies [79b6b33]
- Updated dependencies [f5a1d19]
  - @opfs-lsm/kv@0.5.0

## 0.4.0

### Minor Changes

- cb1ae07: `index(name, by, { include })` declares a sorted or multi index whose entries also hold the listed top-level fields of their document. `queryEntries` on that index returns each entry as `{ id, values, fields }`, with `fields` typed `Pick<T, ...>` and holding the included fields the document has. A list page that shows only those fields now costs one range scan, with no document read. Entries of other indexes and of the rows have no `fields`. The index takes more space, and a write that changes an included field rewrites its entries. Changing `include` under a higher `version` rebuilds the index. `IndexInfo` gains `include`.
  
  The stored catalog format is now 2. A database written by an earlier version fails to open with `DocStoreError` `"schema"`, so open a new database name after you upgrade.
- 0a06cfa: A slot of `eq` takes a value or a list of values: `issues.query({ index: "byStatus", eq: [projectId, ["todo", "started"]], reverse: true, limit: 50 })`. The page holds the documents of every listed value, in the order of the fields after `eq`, then by id, so the 50 most recently updated open issues are one query with no merge in the app. Several slots can hold lists, and each combination is one range, up to 64 combinations. A bound still applies to the field after `eq`, `after`, `reverse` and `offset` work as before, and a document found under two values of a multi index comes once. `queryEntries` gives each entry its own values, and the `fields` of a covering index. `count` returns how many results `query` would return. A list on a unique index or on the rows is a type error and a `DocStoreError` `"query"`. A cursor must be a result of the query: one whose value is not listed throws `"cursor"`.

### Patch Changes

- 5b06650: A write encodes its documents, and a read decodes them, in chunks of about 64 KiB of JSON: one `JSON.parse` and one `TextEncoder` or `TextDecoder` call per chunk instead of one per document. A short ASCII id or query word is encoded without a `TextEncoder` call. The stored bytes are the same. The documents of one change event are parsed together when a listener first reads any `doc`.
- a0131bf: An index build names its index by collection id and index id. A collection that is dropped and declared again keeps its name and reuses its index ids under a new collection id. A build that outlived the `drop` could take the new index for its own, add documents of other collections to it and mark it ready. It now stops once its collection is gone.
- 5f65dcc: A write builds the value of a covering index entry about twice as fast: its fields are written from an ordinary object, which `JSON.stringify` handles several times faster than one with no prototype, and the text is encoded into a shared buffer instead of one `TextEncoder.encode` allocation per entry. A put of one document encodes it the same way. The stored bytes are the same.
- 8abd22c: A write, and `openDocStore`, decide their errors on a state that holds every write acked before the call, from any tab. A tab that had not yet read another tab's write could throw from what it held: `"unique"` for a value the other tab had freed or for a unique index its newer schema had removed, `modify`'s `fn` could get a document the other tab had replaced, and `openDocStore` could throw `"schema"` for a lower version than the one the other tab had stored. Such a call now reads the other tabs' writes and decides again.
- 81644ba: A collection or index named like an `Object.prototype` member, such as `toString` or `__proto__`, throws `"schema"`. Before, such a name could break the open or lose the index. `drop` still takes one, and drops it only when the catalog stores it. A text index's text field may hold `null`, which gives an entry with no words. Every tab must run this version before an app stores `null` text: an older tab derives no entry for it, so its delete leaves one behind.
- 42c5011: `get` and `getMany` read the documents of the state they read from, as queries do. A write on a handle can make another tab's records readable a moment before kv announces them. In that moment a query already showed a collection after the other tab's `clear`, and a `get` right after it still read the cleared documents, or nothing. Every read now takes one kv snapshot and the catalog of that snapshot. The store follows the catalog from kv's change feed by seq, so a read on a handle that is caught up reads no catalog, and a query saves the catalog read it used to make.
- 5df9bc1: A unique value whose index key is exactly kv's 8 KiB limit is found by `eq`, `lte` and `gt`, and counted, as any other stored value. Before, those reads threw `ConstraintError` for a value the store had accepted.
- 634bf1a: Smaller bundles: kv's main-thread JavaScript is 19.5 kB gzip, from 19.8 kB, and its SharedWorker chunk 13.4 kB, from 13.6 kB. The docstore chunk is 0.7 kB smaller before compression. Some docstore error messages changed with it: a `limit` or `offset` that is not valid says "must be an integer of at least 1" (or 0), a schema with a bad `include`, `drop` or text index reports one message for each, and a stored value that is not a JSON object reports "a stored value is not a JSON object". The error classes and codes are the same. A `by` list with a hole, such as `["a", ,]`, is now refused with code `schema`, as a hole in `include` or `drop` is.
- Updated dependencies [4437556]
- Updated dependencies [327c0e8]
- Updated dependencies [66344c2]
- Updated dependencies [488ee4d]
- Updated dependencies [eeaff75]
- Updated dependencies [7d39e3f]
- Updated dependencies [eeaff75]
- Updated dependencies [634bf1a]
- Updated dependencies [df04143]
- Updated dependencies [2def7c4]
- Updated dependencies [402b24d]
- Updated dependencies [fb5b609]
- Updated dependencies [eb929d8]
- Updated dependencies [047eed4]
- Updated dependencies [ec242eb]
- Updated dependencies [3f59e5f]
- Updated dependencies [72d4295]
- Updated dependencies [17f9b12]
- Updated dependencies [ac545e6]
- Updated dependencies [44b72e1]
- Updated dependencies [fa776c8]
- Updated dependencies [33d7488]
- Updated dependencies [3aa934e]
- Updated dependencies [df04143]
- Updated dependencies [a282ddf]
- Updated dependencies [423bec9]
- Updated dependencies [5dee709]
- Updated dependencies [93c2a32]
  - @opfs-lsm/kv@0.4.0

## 0.3.0

### Minor Changes

- bf1f2fc: Queries no longer compare the whole stored catalog. Every `query`, `queryIds` and `count` checks that the collection's schema has not changed since the handle bound it, and that check compared the stored catalog JSON byte for byte. The stored catalog now starts with an 8-byte random revision, written fresh on every catalog change, and the check compares only that revision. Opening a store whose stored schema already matches the declared one now reads the catalog and writes nothing. In the `tracker/goals` benchmark, `assigneeLoad` went from 3.18 ms to 2.28 ms (median of 8 runs each).
  
  This changes the stored format. A database written by an earlier version fails to open with `CorruptDatabaseError`. `destroyDb(name)` from `@opfs-lsm/kv` empties it.
- b42ffa0: A collection is declared with `collection<T>()` and one method per kind of index: `index`, `unique` and `text`. `defineSchema<{ todos: Todo }>()({ ... })` is gone, with the index objects it took. `defineSchema(schema)` now takes one call and returns its argument typed. `IndexDecl` is no longer exported; `CollectionDecl` is the type of a declaration.
  
  Before:
  
  ```ts
  const schema = defineSchema<{ todos: Todo }>()({
  	version: 1,
  	collections: {
  		todos: {
  			open: { by: ["done", "createdAt"] },
  			byTag: { by: "tags[]" },
  			byTitle: { by: "title", unique: true },
  			search: { by: "createdAt", text: "title" },
  		},
  	},
  });
  ```
  
  After:
  
  ```ts
  const schema = defineSchema({
  	version: 1,
  	collections: {
  		todos: collection<Todo>()
  			.index("open", ["done", "createdAt"])
  			.index("byTag", "tags[]")
  			.unique("byTitle", "title")
  			.text("search", "createdAt", "title"),
  	},
  });
  ```
  
  A text index cannot be unique and cannot start with an array field, and an index name cannot repeat: each is a type error now. Every method returns a new declaration, so a base declaration can be shared. The stored catalog does not change, so an existing database opens as before.
- aaa559c: A query takes `offset`: the results to pass over before the first one. It walks the index entries it passes and reads none of their documents. `count` passes over them too.
  
  `getMany`, `get` and `query` parse each document from the bytes kv holds, with no copy between, and `getMany` is one kv read: every document sees the same writes. A query reads the catalog the same way, and it no longer reads the document of the entry past `limit`, which only tells that a next page exists. In the `tracker/goals` benchmark on an Apple M2 Pro (medians of 5 runs before and after, warm), a window of 50 rows at 90% of a project's list went from 0.785 ms to 0.400 ms with `offset`, the column a bulk edit just emptied from 1.02 ms to 0.687 ms, and the issue counts per status from 0.179 ms to 0.146 ms.
- b351ad9: `queryEntries(q)` is new on a collection and on a `view` snapshot. It takes the same query as `queryIds` and returns `{ entries, next }`, where each entry is `{ id, values }`: the document id and the values its index orders it by. It reads no document, so a page of index values costs what `queryIds` costs. Use it to group or merge on indexed fields without loading the documents. In the `tracker/goals` benchmark, counting open issues per assignee with one `queryEntries` went from 3.33 ms to 0.60 ms, and the triage page, which merges four index ranges before loading 50 documents, went from 1.06 ms to 0.78 ms (median of 6 runs each).
- 7c7f4e3: `collection(validator)` takes a Standard Schema validator (zod, valibot, arktype and others) in place of a type: `collection(Todo).index("byCreated", "createdAt")`. The documents are the validator's output, writes take its input, and `put`, `putMany`, `modify` and `modifyMany` store what the validator returns. A rejected document throws `DocStoreError` "invalid" with the validator's `issues` and the `ids` of the document, and so does a validator that returns a Promise, with no issues. Nothing is stored then. Reads never validate. A schema can mix validated collections and collections declared with `collection<T>()`. Validators are not stored: a change to one needs no `version` bump.

### Patch Changes

- 43a4780: A collection's `closed` change event carries kv's `reason`: `"close"` when the kv handle was closed, `"destroyed"` when `destroyDb` removed its database.
- 4b1a235: A write that replaces a document compares its old and new index entries byte by byte when each side has 16 entries or fewer. It built a string per index key and a `Map` for every document.
- 25988a7: A store stays usable after `dangerousDestroy`. Until any store wrote a catalog again, its reads and writes threw `CorruptDatabaseError: the docstore catalog is gone`, whether the destroy came from its own kv handle or from another tab. It now reads the emptied database as empty, and its next write stores the catalog that a fresh open would write. A `clear` whose sweep had not run when the destroy landed no longer deletes the documents written after the destroy.
- 994a789: A document id and a text index value encode into one reused buffer and are copied out, which skips the allocation `TextEncoder.encode` makes on every call. The stored bytes are the same.
- 02a506c: The README's "Storage quota" section answers kv's `db.onStorageFull`, which replaces `maxBytes` and `db.onPressure`.
- b4fb28b: A `query`, `queryIds`, `count` or `view` that started before a `clear` no longer makes later `get` and `getMany` calls return the documents the clear removed.
- 830fa2a: Smaller bundles: `openDb` ships about 760 bytes less brotli and `openDocStore` about 800 less, with no change to the app API, to the disk format or to any read or write path. Two changes to the `@opfs-lsm/kv/testing` entry come with it: `EngineHost.compact(name)` is gone, since the SharedWorker no longer ships a method that only tests call, and the `trace` option of `openHarnessDb` is gone with the `OpenTrace` and `OpenSpan` types and the open timing they recorded.
- 34430fb: `@opfs-lsm/kv/tuple` is a new subpath export. It encodes a tuple of null, booleans, finite numbers and strings as key bytes that sort in tuple order, decodes them, and returns the `KeyBounds` of every key that continues a tuple. To scan the keys under a tuple prefix, use `tupleBounds`, not `prefixBound`. `prefixBound` also returns the keys where the last string of the prefix goes on with U+0000, so `["a"]` would match `["a\u0000b"]`. The main `@opfs-lsm/kv` entry is unchanged. `@opfs-lsm/docstore` now imports this codec instead of carrying a copy, and writes the same key bytes.
- d05b833: A document id, a fate storage key or an Automerge storage key segment that starts with U+FEFF now comes back with it. Reads, queries and scans used to drop the leading U+FEFF, because the UTF-8 decoder treated it as a byte order mark, so `"\uFEFFa"` came back as `"a"`.
- Updated dependencies [44be297]
- Updated dependencies [830fa2a]
- Updated dependencies [65a7368]
- Updated dependencies [92dd1a4]
- Updated dependencies [4ffe314]
- Updated dependencies [a61d279]
- Updated dependencies [206b371]
- Updated dependencies [5163013]
- Updated dependencies [578fbd7]
- Updated dependencies [bfcee61]
- Updated dependencies [e42c671]
- Updated dependencies [02a506c]
- Updated dependencies [802afdd]
- Updated dependencies [c87f21f]
- Updated dependencies [aaa559c]
- Updated dependencies [cb12766]
- Updated dependencies [eb1497d]
- Updated dependencies [34430fb]
- Updated dependencies [58de646]
- Updated dependencies [41a7777]
- Updated dependencies [51a92e6]
  - @opfs-lsm/kv@0.3.0

## 0.2.1

### Patch Changes

- 0a3e09c: First public release of the @opfs-lsm packages: a browser key-value store on OPFS with a live change feed, a document store with indexes on top of it, and Yjs, Automerge, TanStack DB and fate sync adapters.
- Updated dependencies [0a3e09c]
  - @opfs-lsm/kv@0.2.1

## 0.2.0

### Minor Changes

- 69f7830: Declare an index's fields with `by` instead of `on`, and mark an array field with a `[]` suffix instead of `multi: true`. For example, `{ on: "tags", multi: true }` becomes `{ by: "tags[]" }`. `defineSchema` now rejects a misspelled option such as `uniqe` at compile time, and opening a schema with an unknown option, `on` and `multi` included, throws `DocStoreError "schema"`. `IndexInfo.on` is now `IndexInfo.by`, with `[]` on the first field of a multi index. The stored catalog is unchanged, so existing databases open as before.
- 61b9a4f: docstore is now published. A collection gains `indexes`, the indexes its schema declares; `view`, which reads queries and documents from one kv snapshot and reports the snapshot's `seq`; `modifyMany`, a read-modify-write of several documents in one transaction that loses no update to another tab; and `changes`, every change to the collection's documents from every tab, with a `gap` event when the collection is cleared or dropped. Queries now read through a snapshot, so a query that a newer schema's redefinition overtakes returns the state it started in instead of failing with `"schema"`.

### Patch Changes

- 7eccd98: `putMany` into a collection with no index reads no row: the transaction reads only the catalog and writes every document. Such a put no longer skips a document whose stored bytes would not change.
- 3c8c6f2: `get` and `getMany` no longer read the catalog from kv before each read. The store keeps its catalog current from kv's change feed and reads it again only after a `gap`. A read that runs while another tab's `clear` or schema change is still arriving on this handle answers from before that change, as a read just ahead of it would.
- a356ebe: `modify` and `modifyMany` on a collection without a unique index read each document once, inside the kv transaction that writes it, and run `fn` there. Before, they read every document before the transaction and kv read it again inside. A new document's index entries are written without diffing them against an empty list.
- cbd6d5c: Add `tx.deleteRange(bounds, { through? })` to `batch`, which removes every row in `[start, endExclusive)` in one op, however many rows that is. It removes the rows written before its batch, or with `through` only those last written at or below that seq, and never its own batch's puts. Every read skips the removed rows, in every tab, and a `view` opened before it keeps reading them. `changes()` reports it as a `deleteRange` op with its `through` resolved. `KeyBounds` and `DeleteRangeOptions` are exported.
  
  Manifests move to version 4, which records the range deletes. This build refuses a database whose newest manifest is version 3 or older with `CorruptDatabaseError`, and an older build refuses a version 4 manifest the same way; `destroyDb(name)` empties either.
  
  A docstore change feed sends a `gap` when a kv range delete reaches a collection's rows.
- d33afb3: A batch no longer has a limit of 10,000 ops. The limit of 8 MiB per batch stays, and it now counts 256 bytes for each op on top of the key bytes and the value bytes, as the memtable does. A batch of small ops can hold about 30,000 of them. A batch of fewer than 10,000 ops that was within about 2.4 MiB of the limit is now over it. The separate limit of 16 MiB per value is gone: no write could reach it, because a `put` is a batch of one op.
- 83ce8e1: Every package now declares `sideEffects` in its `package.json`, so webpack and esbuild drop the modules an app does not import. With webpack, an app that imports only the error classes from `@opfs-lsm/kv` bundles 135 bytes brotli instead of 438, and no longer gets the SharedWorker chunk and the wasm file in its build output.
- Updated dependencies [a410ea1]
- Updated dependencies [912ab8a]
- Updated dependencies [2edac58]
- Updated dependencies [594b30b]
- Updated dependencies [cad8e27]
- Updated dependencies [b319e37]
- Updated dependencies [b5f8283]
- Updated dependencies [1330fd2]
- Updated dependencies [9d6d98b]
- Updated dependencies [1e3d0b1]
- Updated dependencies [7de83db]
- Updated dependencies [2c55877]
- Updated dependencies [39a80af]
- Updated dependencies [cbd6d5c]
- Updated dependencies [bb30bad]
- Updated dependencies [911ab89]
- Updated dependencies [d33afb3]
- Updated dependencies [f31c858]
- Updated dependencies [b3ea475]
- Updated dependencies [328ae0d]
- Updated dependencies [bbf4302]
- Updated dependencies [9c9e818]
- Updated dependencies [bef2766]
- Updated dependencies [afbf970]
- Updated dependencies [fbe16fb]
- Updated dependencies [f172e80]
- Updated dependencies [5c5730d]
- Updated dependencies [04db272]
- Updated dependencies [9be5912]
- Updated dependencies [83ce8e1]
- Updated dependencies [d5962d5]
- Updated dependencies [e041971]
- Updated dependencies [1d97eaa]
- Updated dependencies [a93f292]
- Updated dependencies [ac8f49f]
  - @opfs-lsm/kv@0.2.0
