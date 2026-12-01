# @opfs-lsm/docstore

A typed document store on [`@opfs-lsm/kv`](../kv/README.md). You say which documents you want, and it reads them through the indexes you declare.

```sh
pnpm add @opfs-lsm/docstore @opfs-lsm/kv
```

```ts
import { collection, openDocStore } from "@opfs-lsm/docstore";

type Todo = {
	id: string;
	title: string;
	done: boolean;
	createdAt: number;
	tags: string[]
};
const store = await openDocStore({
	name: "app",
	version: 1,
	collections: {
		todos: collection<Todo>().index("open", ["done", "createdAt"]),
	},
});
const todos = store.collection("todos");
await todos.put({
	id: "t1",
	title: "Buy milk",
	done: false,
	createdAt: 1,
	tags: ["home"]
});

const open = todos.where({ done: false }).orderBy("createdAt", "desc");
await open.limit(50).docs();
// => [{ id: "t1", ... }], read through the index "open"
const stop = open.limit(50).watch((docs) => console.log(docs));
// logs the list now, and again after each write that changes it
```

## Schemas

A schema names each collection, with its document type and its indexes. `defineSchema` declares one apart from `openDocStore`, and the rest of this page uses this one.

```ts
import { defineSchema } from "@opfs-lsm/docstore";

type User = { id: string; email?: string };
const schema = defineSchema({
	version: 1,
	// an integer of at least 1. Bump it on every change to
	// collections
	collections: {
		todos: collection<Todo>()
			.index("open", ["done", "createdAt"])  // sorted
			.index("byTag", "tags[]")              // multi
			.text("search", "createdAt", "title"), // text
		users: collection<User>().unique("byEmail", "email"), // unique
	},
});
```

`collection<T>()` starts a declaration. `index`, `unique` and `text` each take the index name, then `by`: a field, or a list of fields. `text` takes the string field to search as its third argument, and `index` can take `{ include }` ([Included fields](#included-fields)). Each call returns a new declaration, so you can share a base.

```ts
const base = collection<Todo>().index("open", ["done", "createdAt"]);
const withSearch = base.text("search", "createdAt", "title");
// base is unchanged
```

`openDocStore` takes the schema's fields beside `name`, so a schema declared apart spreads in. It opens kv by `name`, and takes kv's other [options](../kv/README.md#options) too.

```ts
const store = await openDocStore({ name: "app", ...schema });
// the first open stores the schema, with every index ready
const todos = store.collection("todos");
const users = store.collection("users");
await store.whenIdle();
// this handle's background backfills are done
// docstore owns the kv keys that start with byte 0x64
```

`store.db` is the kv handle, to share with other packages, such as `@opfs-lsm/yjs`. `store.close()` closes it. To open kv yourself, pass it as `db` instead of `name`. Then you close it: `store.close()` leaves a `db` you passed open.

```ts
import { openDb } from "@opfs-lsm/kv";

const kv = await openDb({ name: "app" });
const shared = await openDocStore({ db: kv, ...schema });
await shared.close(); // kv stays open
await kv.close();
```

## Documents

A document is a JSON object with a string `id`. Declare its type with `type`, because an `interface` does not satisfy `JsonDoc`.

```ts
interface Card { id: string }
collection<Card>(); // type error
collection<{ // type error, and so are Map, Uint8Array,
	// and classes
	id: string; at: Date
}>();
collection<{ id: string; at: number }>(); // ok
```

The store keeps `JSON.stringify(doc)` and returns its `JSON.parse`. Indexes read that stored form too.

```ts
const todo: Todo = {
	id: "t1",
	title: "Buy milk",
	done: false,
	createdAt: -0,
	tags: ["home"]
};
await todos.put(todo); // upsert
await todos.get("t1");
// => { id: "t1", title: "Buy milk", done: false, createdAt: 0,
//    tags: ["home"] }
await todos.get("t9"); // => undefined
await todos.getMany(["t9", "t1"]);
// => [undefined, { id: "t1", ... }]
// undefined fields drop, -0 becomes 0, and NaN becomes null
// getMany is one read: every document sees the same writes
```

`putMany` writes in one kv transaction, so every document lands or none does. In a collection with no index, it writes every document, even one whose bytes would not change.

```ts
await todos.putMany([todo, { ...todo, id: "t2" }]);
await todos.put(todo); // same stored bytes, so nothing is written
await todos.put({ ...todo, id: "" });
// throws DocStoreError "document", see Limits
```

## Updates

`modify` reads, runs `fn`, and writes with no other write from any tab in between. `fn` may run more than once, so keep it pure.

```ts
await todos.modify("t1", (t) => ({ ...t, done: true }));
// => { id: "t1", ..., done: true }
await todos.modify("t9", (t) => t);
// => undefined, and fn never runs
await todos.modify("t1", (t) => ({ ...t, id: "t2" }));
// throws DocStoreError "document"
```

`modifyMany` does the same for several ids in one kv transaction. `fn` returns one entry per id.

```ts
await todos.modifyMany(["t1", "t2", "t3"], ([t1]) => [
	t1 && { ...t1, done: false },
	// a document is stored under its slot's id
	null,      // null deletes t2
	undefined, // undefined leaves t3, which still counts as read
]);
await todos.modifyMany(["t1", "t1"], (ts) => ts);
// throws DocStoreError "document", repeated id
await todos.modifyMany(["t1"], () => []);
// throws DocStoreError "document", wrong length
```

Unique indexes are checked across the whole call, so two users can swap emails.

```ts
await users.modifyMany(["u1", "u2"], ([u1, u2]) => [
	u2 && { ...u2, id: "u1" }, // u1 takes u2's email
	u1 && { ...u1, id: "u2" }, // u2 takes u1's email
]);
```

## Validators

Give `collection` a [Standard Schema](https://standardschema.dev) validator in place of a type. zod, valibot, arktype and others implement it, and docstore adds no dependency. The document type is the validator's output, and the indexes are checked against it. A schema can mix validated collections and collections declared with a type.

```ts
import * as v from "valibot";

const Task = v.object({
	id: v.string(),
	title: v.pipe(v.string(), v.minLength(1)),
	done: v.optional(v.boolean(), false),
	createdAt: v.number(),
});
const schema = defineSchema({
	version: 1,
	collections: {
		tasks: collection(Task).index("byCreated", "createdAt"),
	},
});
const tasks = (await openDocStore({ name: "app", ...schema })).collection("tasks");
```

`put`, `putMany`, and every document that `modify` or `modifyMany` returns go through the validator. The store keeps the validator's output, and reads the `id` from it: a validator that rewrites the id stores a `put` under the new one.

```ts
await tasks.put({ id: "t1", title: "Buy milk", createdAt: 1 });
await tasks.get("t1");
// => { id: "t1", title: "Buy milk", done: false, createdAt: 1 }
await tasks.modify("t1", (t) => ({ ...t, done: true }));
await tasks.put({ id: "t2", title: "", createdAt: 2 });
// throws DocStoreError "invalid", and nothing is stored
// its issues are the validator's: [{ message, path }]
```

Writes take the validator's input type, and reads return its output type. A transform makes the two differ. `modify` then turns the stored form back into an input.

```ts
const Visit = v.object({
	id: v.string(),
	at: v.pipe(v.date(), v.transform((d) => d.getTime())),
});
// with visits, a collection declared with Visit
await visits.put({ id: "v1", at: new Date() }); // stores at as a number
await visits.modify("v1", (x) => ({ ...x, at: new Date(x.at) }));
await visits.modify("v1", (x) => ({ ...x }));
// type error: at is a number, and the input takes a Date
```

A validator must be synchronous: one that returns a Promise throws `"invalid"` with no issues. An error it throws itself reaches the caller as it is, and nothing is stored. Reads never validate. The validators are not stored, so a change to one needs no `version` bump. They guard this handle's writes only: another schema, another tab or `kv.ingest` can still write documents they would reject.

## Deletes

```ts
await todos.putMany([
	todo,
	{ ...todo, id: "t2" },
	{ ...todo, id: "t3" }
]);
await todos.delete("t1"); // => true
await todos.delete("t1"); // => false
await todos.deleteMany(["t2", "t3", "t3", "t9"]);
// => 2, the distinct ids that existed
await todos.clear();      // one kv write, at any size
```

`clear` deletes every document and index entry with one kv range delete, in the write that updates the catalog, so every reader and writer stops seeing them at once. Like any kv range delete, it makes every tab rebuild its memtable once.

## Queries

`where` says which documents you want. `orderBy`, `limit` and `offset` say in which order, and which part. docstore reads them through the declared index that suits the query, and through the documents in id order when none does. The examples start from these todos.

```ts
await todos.putMany([
	{
		id: "a",
		title: "Buy milk",
		done: false,
		createdAt: 3,
		tags: ["home", "shop"]
	},
	{
		id: "b",
		title: "Fix window",
		done: true,
		createdAt: 1,
		tags: []
	},
	{
		id: "c",
		title: "Call mom",
		done: false,
		createdAt: 2,
		tags: ["home", "home"]
	},
]);
```

```ts
const open = todos.where({ done: false }).orderBy("createdAt", "desc");
await open.docs();  // => [{ id: "a", ... }, { id: "c", ... }]
await open.first(); // => { id: "a", ... }
await open.count(); // => 2
```

A query reads nothing until `docs`, `first`, `count` or [`watch`](#live-queries). Each of them reads one kv snapshot. `where`, `orderBy`, `limit` and `offset` each return a new query, so a page and its total share a base.

```ts
const page = open.limit(1);
await page.docs();           // => [{ id: "a", ... }]
await page.offset(1).docs(); // => [{ id: "c", ... }]
await open.docs();           // => [{ id: "a", ... }, { id: "c", ... }]
```

### Conditions

`where` takes one condition per field: a value, a list of values, a range, or the words to find. A field can be a dot path of up to four segments, such as `"meta.due"`.

```ts
await todos.where({ createdAt: 2 }).docs();
// => [{ id: "c", ... }]
await todos.where({ createdAt: [1, 3] }).docs();
// => [{ id: "a", ... }, { id: "b", ... }], one of the values
await todos.where({ createdAt: { gte: 2 } }).docs();
// => [{ id: "a", ... }, { id: "c", ... }]
await todos.where({ createdAt: { gt: 1, lt: 3 } }).docs();
// => [{ id: "c", ... }]
await todos.where({ title: { match: "mom ca" } }).docs();
// => [{ id: "c", ... }], the words a text index finds
await todos.where({}).count();
// => 3, every document
// without orderBy, the documents come in id order
```

A document must fit every condition, of every `where` call.

```ts
await todos.where({ done: false, createdAt: { gte: 3 } }).docs();
// => [{ id: "a", ... }]
await todos.where({ done: false }).where({ title: { match: "mom" } }).docs();
// => [{ id: "c", ... }]
```

On an array field, a value matches a document whose array holds it.

```ts
await todos.where({ tags: "home" }).docs();
// => [{ id: "a", ... }, { id: "c", ... }]
await todos.where({ tags: ["shop", "work"] }).docs();
// => [{ id: "a", ... }], it holds one of them
await todos.where({ tags: "home" }).where({ tags: "shop" }).docs();
// => [{ id: "a", ... }], it holds both
```

`null` matches a field that is `null` or missing. A range keeps the values of the type of its bounds, so `null`, a missing field and an array are in no range.

```ts
await users.putMany([{ id: "u1", email: "ada@example.com" }, { id: "u2" }]);
await users.where({ email: null }).docs();
// => [{ id: "u2" }]
await users.where({ email: { gte: "" } }).docs();
// => [{ id: "u1", email: "ada@example.com" }], every string
```

`match` keeps a document when every word of the pattern occurs inside a word of the field, whatever the case. A word ends at every character that is not a letter, a combining mark or a digit.

```ts
await todos.where({ title: { match: "ow" } }).docs();
// => [{ id: "b", ... }], "ow" is inside "window"
await todos.where({ title: { match: "MOM ca" } }).docs();
// => [{ id: "c", ... }], every word must match
await todos.where({ title: { match: " - " } }).count();
// => 3, a pattern with no words keeps every document
// a field that is not a string matches no word
```

A field set to `undefined` has no condition, so a filter the user left empty needs no spread. An empty list is a condition that no document fits.

```ts
const tags: string[] = [];
await todos.where({ tags: tags.length > 0 ? tags : undefined, title: { match: "" } }).count();
// => 3, neither field filters
await todos.where({ tags }).count();
// => 0, no value to match
```

The types refuse a field the document lacks and a value of another type. A mistake they cannot see throws from the call that got it.

```ts
todos.where({ tite: "x" });           // type error, not a field of Todo
todos.where({ createdAt: "2024" });   // type error, a number field
todos.where({ tags: { gte: "a" } });  // type error, an array field
// takes values
todos.where({ createdAt: {} });
// throws DocStoreError "query", no bound
todos.where({ createdAt: { gt: 1, gte: 1 } });
// throws DocStoreError "query"
todos.where({ createdAt: Number.NaN });
// throws DocStoreError "query"
// a value is null, a boolean, a finite number, or a string with
// no lone surrogate
```

### Order

`orderBy` orders by a field. Chain it for more fields.

```ts
await todos.orderBy("createdAt").docs();
// => [{ id: "b", ... }, { id: "c", ... }, { id: "a", ... }]
await todos.orderBy("done").orderBy("createdAt", "desc").docs();
// => [{ id: "a", ... }, { id: "c", ... }, { id: "b", ... }]
await todos.orderBy("done", "desc").docs();
// => [{ id: "b", ... }, { id: "c", ... }, { id: "a", ... }]
// a and c tie, and come in id order: descending, since every
// orderBy is "desc"
```

Values order as they do in an index: `null`, then `false`, `true`, numbers, and strings by UTF-8 bytes. A missing field orders as `null`, and an array or an object after every string.

### Limit and offset

```ts
const newest = todos.orderBy("createdAt", "desc");
await newest.limit(2).docs();
// => [{ id: "a", ... }, { id: "c", ... }]
await newest.offset(2).limit(2).docs();
// => [{ id: "b", ... }]
await newest.offset(1).first();
// => { id: "c", ... }
await newest.limit(2).count();
// => 3, count ignores orderBy, limit and offset
newest.limit(-1);
// throws DocStoreError "query"
```

### The index a query reads

`explain` shows how `docs` and `count` read, and reads nothing.

```ts
todos.where({ done: false }).orderBy("createdAt").explain();
// => {
//   docs: { kind: "index", index: "open", ranges: 1, ordered: true,
//     exact: true },
//   count: { kind: "index", index: "open", ranges: 1, ordered: false,
//     exact: true },
// }
```

| Field | What it says |
|---|---|
| `kind` | `"index"`: ranges of `index`. `"scan"`: the documents in id order. `"ids"`: the `where` names the ids, and those documents are read by id. `"none"`: no document can fit, so nothing is read. |
| `ranges` | How many ranges of the index it reads, one after the other. |
| `ordered` | The index yields the order, so a `limit` stops the read early. When false, every match is read, then sorted. |
| `exact` | The index holds only matches. When false, docstore reads more documents and keeps those that fit. A `count` on an exact query counts index entries and reads no document. |
| `each` | The index fields the `where` gives no value, before the fields it reads by. The read first finds the values they hold, one seek per value, and reads `ranges` ranges for each. |
| `or` | The plan the read turns to. With `each`: when those fields hold more than 64 combinations of values. On a read that is `ordered` and not `exact`: when its first page finds few matches, and `or` holds fewer documents than the read has left. |

```ts
todos.where({ tags: "home" }).explain().docs;
// => { kind: "index", index: "byTag", ranges: 1, ordered: true,
//      exact: true }
todos.where({ title: { match: "milk" } }).orderBy("createdAt").explain().docs;
// => { kind: "index", index: "search", ranges: 1, ordered: true,
//      exact: true }
todos.where({ done: false, title: "Buy milk" }).explain().docs;
// => { kind: "index", index: "open", ranges: 1, ordered: false,
//      exact: false }
// it reads the todos that are not done, keeps the one with this
// title, and sorts by id
todos.orderBy("title").explain().docs;
// => { kind: "scan", ranges: 1, ordered: false, exact: true }
// no index is ordered by title
todos.where({ id: ["a", "b"] }).explain().docs;
// => { kind: "ids", ids: ["a", "b"] }
todos.where({ createdAt: [] }).explain().docs;
// => { kind: "none" }
```

An index serves a query whole when its `by` starts with the fields that the `where` gives a value or a list, and goes on with the field it bounds or the fields it orders by. It still does when the `where` skips one of those first fields, if that field holds few values.

```ts
// issues: .index("byStatus", ["projectId", "status", "updatedAt"])
issues
	.where({ projectId, status: ["todo", "started"] })
	.orderBy("updatedAt", "desc")
	.limit(50)
	.explain().docs;
// => { kind: "index", index: "byStatus", ranges: 1, ordered: true,
//      exact: true }
// In SQL: WHERE projectId = ? AND status IN ('todo', 'started')
// ORDER BY updatedAt DESC LIMIT 50
issues.where({ projectId }).orderBy("updatedAt", "desc").limit(50).explain().docs;
// => { kind: "index", index: "byStatus", ranges: 1, ordered: true,
//      exact: true, each: ["status"],
//      or: { kind: "index", index: "byStatus", ranges: 1,
//        ordered: false, exact: true } }
// one range per status the project holds, merged by updatedAt
```

**Note.** A query reads an index only when the index holds every document it can return. A [unique](#unique) index has no entry for a document without one of its fields, so it serves a `where` with a value that is not `null`, or a range, on each field of `by`. A [multi](#multi) index has no entry for a document with no element, so it serves a `where` with a value that is not `null` on its array field. A query plans only over the indexes this handle can read now: one that is building, failed, or redefined by a newer schema is passed over, and the query reads another index or the documents. An [index read](#index-reads) of such an index throws, and [`snap.indexes`](#snapshots) leaves it out.

**Note.** A `count` scans every entry it counts in one go. So on one collection handle it starts once no other query is reading, and the documents asked with it come first.

## Live queries

`watch` keeps a result up to date. It calls `next` with the documents after a first read, then again each time they change. `watchCount` does the same for `count`.

```ts
const open = todos.where({ done: false }).orderBy("createdAt", "desc");
const stop = open.limit(50).watch(
	(docs) => console.log(docs.map((t) => t.id)),
	(err) => console.error(err),
);
const stopCount = open.watchCount((n) => console.log(n));
// each logs its first result: ["a", "c"], and 2
await todos.put({ ...todo, id: "d", done: false, createdAt: 4 });
// logs ["d", "a", "c"], and 3
await todos.modify("b", (t) => ({ ...t, title: "Fix door" }));
// logs nothing: b is done, so neither result changed
stop();
stopCount();
```

A watch follows the writes of this handle, of other handles and of other tabs. A document that did not change is the same object as in the result before, so a keyed list redraws only the rows that changed.

```ts
let last: Todo[] = [];
todos.orderBy("createdAt").watch((docs) => {
	console.log(docs[0] === last[0]);
	last = docs;
});
// logs false, for the first result
await todos.modify("a", (t) => ({ ...t, title: "Buy oat milk" }));
// logs true: b comes first, and did not change
```

`error` gets what ended the watch, and nothing is called after it.

```ts
import { ClosedError } from "@opfs-lsm/kv";

const total = todos.where({}).watchCount(
	(n) => console.log(n),
	(err) => console.log(err instanceof ClosedError),
);
await store.close(); // logs true
// a read that fails ends the watch with its error
// with no error callback, any failure but a close is logged
```

| Promise | Detail |
|---|---|
| `next` is never called from inside `watch` or `watchCount` | The first call follows the first read. |
| `next` is not called for the same result twice | A write that leaves the result as it was calls nothing. |
| `stop()` stops every call | A read in flight included. |
| A callback that throws keeps its watch | The error is logged. |

**Note.** A watcher reads again only for a write that may change its result: one whose document fits the `where` now, or may have fit it before. It reads once for a burst of writes, and once more for the writes that land during that read. A count on a query that a sorted index answers alone, with no `include`, follows each write with no read. `watch` is built on [`changes`](#changes), and the watchers of one collection handle share one listener. A [`clear`](#deletes) makes every watcher read again.

## Indexes

An index declares what a query can read fast. `by` takes a field, a dot path such as `"meta.due"` up to four segments, or a list of 1 to 8 fields. The examples read each index by name, as [Index reads](#index-reads) explains, to show its entries. They start from the todos of [Queries](#queries).

### Sorted

```ts
// one entry per document, ordered by its fields' values, then
// by id
await todos.queryIds({ index: "open" });
// => { ids: ["c", "a", "b"] }
todos.indexes.get("open");
// => { kind: "sorted", by: ["done", "createdAt"], unique: false }
// a document without a field of by has its entry under null there
```

### Multi

`"tags[]"` reads each element of the array at `tags`. Only the first field of `by` can end in `[]`.

```ts
// one entry per distinct element, so a document can match more
// than once
await todos.queryIds({ index: "byTag" });
// => { ids: ["a", "c", "a"] }
await todos.queryIds({ index: "byTag", eq: ["home"] });
// => { ids: ["a", "c"] }
// an empty or missing array gives no entry, and a scalar gives one
// a document without another field of by has null there
// with by: ["tags[]", "createdAt"], each entry is one tag, then
// createdAt
```

### Included fields

`include` names top-level fields that each entry of a sorted or multi index also holds. `queryEntries` returns them without reading the documents, so a list that shows only those fields costs one range scan, not a scan and a read per row.

```ts
const withList = collection<Todo>().index("list", ["done", "createdAt"], {
	include: ["title", "tags"],
});
// a store whose todos are withList
await todos.queryEntries({ index: "list", eq: [false] });
// => { entries: [
//      { id: "c", values: [false, 2],
//        fields: { title: "Call mom", tags: ["home", "home"] } },
//      { id: "a", values: [false, 3],
//        fields: { title: "Buy milk", tags: ["home", "shop"] } }] }
// fields is typed Pick<Todo, "title" | "tags">. A field the
// document lacks is left out, and the document still has its entry
```

**Note.** Each entry stores a copy of its fields, so the index takes more space, and a write that changes an included field rewrites the document's entries in that index. Include what a list shows, not the whole document. An included field can hold any JSON value. `index` takes up to 16 of them, `unique` and `text` take none. The included fields of one document may take at most 1 MiB in one index, counted once per entry: a larger document is one the index cannot hold.

### Text

```ts
// ordered by createdAt, carrying the lowercased words of title
// a word ends at every character that is not a letter, a combining mark or a digit
await todos.queryIds({ index: "search", match: "ow" });
// => { ids: ["b"] }, "ow" is inside "window"
await todos.queryIds({ index: "search", match: "MOM ca" });
// => { ids: ["c"] }, every word must match
await todos.queryIds({ index: "search", gte: 2, match: "m" });
// => { ids: ["c", "a"] }
await todos.queryIds({ index: "search", match: " - " });
// => { ids: ["b", "c", "a"] }, no words is no filter
await todos.queryIds({ // type error, open is not a text index
	index: "open",
	match: "milk"
});
```

A text index takes no array field in `by`, and cannot be unique or include fields. A document whose text field is `null` or missing has an entry with no words, which a query without words in `match` reads and a `match` with words never finds.

### Unique

```ts
await users.put({ id: "u1", email: "ada@example.com" });
await users.put({ id: "u2", email: "ada@example.com" });
// throws DocStoreError "unique"
await users.putMany([{ id: "u3" }, { id: "u4" }]);
// no email, so no entry and no conflict: a unique index holds
// only the documents that have every field of by
await users.put({ id: "u5", email: "\uD800" });
// throws DocStoreError "document"
// an indexed value is null, a boolean, a number, or a string with
// no lone surrogate
// sorted and multi indexes can be unique, text indexes cannot
```

## Index reads

`query`, `queryIds`, `queryEntries` and `count` read one index by name, and `where` is built on them. Use them for what a `where` query does not give: a cursor to the next page, a prefix, or the entries of an index without their documents.

```ts
await todos.query({ index: "open", eq: [false] });
// => { docs: [{ id: "c", ... }, { id: "a", ... }] }, in index order
await todos.queryIds({});
// => { ids: ["a", "b", "c"] }, without index, in id order
```

`index` can be a union, such as a sort the user picks. The read then type-checks if it suits every index in the union.

```ts
declare const sort: "open" | "search";
await todos.queryIds({ index: sort, reverse: true, limit: 20 });
await todos.queryIds({ index: sort, match: "milk" }); // type error,
// open is not a text index
```

### Bounds

`eq` fixes the first fields of `by`. `gt`, `gte`, `lt`, and `lte` bound the next one.

```ts
await todos.queryIds({ index: "open", eq: [false], gt: 2 });
// => { ids: ["a"] }
await todos.queryIds({ index: "open", gte: false, lt: true });
// => { ids: ["c", "a"] }
await todos.queryIds({ lt: "b" });
// => { ids: ["a"] }, in id order
await todos.queryIds({ index: "open", gt: 2 }); // type error,
// done comes first
await todos.queryIds({ index: "open", gt: false, gte: false });
// throws DocStoreError "query"
```

### Prefixes

```ts
await users.queryIds({ index: "byEmail", startsWith: "ada@" });
// => { ids: ["u1"] }
await todos.queryIds({ startsWith: "a" }); // => { ids: ["a"] }
await users.queryIds({
	index: "byEmail",
	startsWith: "a",
	lt: "b"
});
// throws DocStoreError "query"
```

### Cursors

`next` is exclusive, and each page reads one kv snapshot. An `after` made before a `clear` stays valid and resumes after its position, so documents written since that sort at or before it are skipped. One made before the index was redefined throws `"cursor"`.

```ts
const first = await todos.queryIds({ index: "open", limit: 2 });
// => { ids: ["c", "a"], next }
const rest = await todos.queryIds({
	index: "open",
	after: first.next
});
// => { ids: ["b"] }
rest.next; // => undefined, nothing follows
await todos.queryIds({
	index: "open",
	eq: [true],
	after: first.next
});
// throws DocStoreError "cursor"
await todos.queryIds({ index: "open", limit: 0 });
// throws DocStoreError "query"
```

### Offsets

`offset` passes over results before the first one. It walks the entries it passes and reads none of their documents, so a far page costs less than the pages before it would. To go on from a page, `after` is cheaper: it starts at the cursor.

```ts
await todos.queryIds({ index: "open", offset: 1, limit: 1 });
// => { ids: ["a"], next }
await todos.count({ index: "open", offset: 1 }); // => 2
await todos.queryIds({ index: "open", offset: -1 });
// throws DocStoreError "query"
```

### Reverse

```ts
const back = await todos.queryIds({
	index: "open",
	reverse: true,
	limit: 1
});
// => { ids: ["b"], next }
await todos.queryIds({
	index: "open",
	reverse: true,
	after: back.next
});
// => { ids: ["a", "c"] }
await todos.query({ index: "open", reverse: true });
// => { docs: [{ id: "b", ... }, ...] }
```

### Several values of a field

An index keeps the entries of one value of a field together, in a run of their own. In `open`, the todos that are not done come first in `createdAt` order, and the done ones follow. So "the oldest todos, done or not" are two runs, read and merged by `createdAt`.

A slot of `eq` takes a value, or a list of values that the field can have. The query reads one run per value and merges them. Nothing else changes: a bound applies to the field after `eq`, and the results come in the order of the fields after `eq`, then by id. The order does not follow the listed field: for the results of one value after those of another, run one query per value.

```ts
// the entries of "open", ordered by done, then createdAt
//   [false, 2] c
//   [false, 3] a
//   [true, 1]  b
await todos.queryIds({ index: "open", eq: [[false, true]] });
// => { ids: ["b", "c", "a"] }, by createdAt across both values
await todos.queryEntries({
	index: "open",
	eq: [[false, true]],
	limit: 2
});
// => { entries: [{ id: "b", values: [true, 1] },
//      { id: "c", values: [false, 2] }], next }
// each entry has its own values
```

With more fields, the list sits in the slot of the field it is about: `eq: [projectId, ["todo", "started"]]` on the `byStatus` index of [The index a query reads](#the-index-a-query-reads).

`limit`, `offset`, `after` and `reverse` work as in any index read, and the order the values are listed in does not matter. A cursor must belong to a result of the same query, so it throws `"cursor"` when its own value is not listed.

```ts
const first = await todos.queryIds({
	index: "open",
	eq: [[true, false]],
	limit: 2
});
// => { ids: ["b", "c"], next }
await todos.queryIds({
	index: "open",
	eq: [[true, false]],
	after: first.next
});
// => { ids: ["a"] }
await todos.queryIds({
	index: "open",
	eq: [[true]],
	after: first.next
});
// throws DocStoreError "cursor", c holds false, and only true is listed
await todos.queryIds({
	index: "open",
	eq: [[false, true]],
	reverse: true,
	limit: 1
});
// => { ids: ["a"], next }
```

A bound applies to the field after `eq`, in every run.

```ts
await todos.queryIds({ index: "open", eq: [[false, true]], gt: 1 });
// => { ids: ["c", "a"] }, the bound is on createdAt
```

On a multi index, a document that holds two of the values comes once, and `count` counts documents. `queryEntries` gives its entry of the smaller value, or of the larger one with `reverse`. An index with `include` returns each entry's `fields` here too.

```ts
await todos.queryIds({ index: "byTag", eq: [["home", "shop"]] });
// => { ids: ["a", "c"] }, a holds both
await todos.count({ index: "byTag", eq: [["home", "shop"]] });
// => 2
```

**Note.** That `count` walks the entries to count each document once, where a count of one value reads none. `offset` also walks the entries it passes on any read with a list.

Several slots can hold lists. Each combination of one value per slot is a run, and the runs merge as before.

```ts
await todos.queryIds({
	index: "open",
	eq: [[false, true], [1, 3]]
});
// => { ids: ["a", "b"] }, [false, 3] and [true, 1], by id
```

An empty list matches nothing, and a query takes up to 64 combinations once repeated values are dropped. A unique index and the documents in id order take no lists.

```ts
await todos.queryIds({ index: "open", eq: [[]] });
// => { ids: [] }
await users.queryIds({ index: "byEmail", eq: [["a", "b"]] });
// type error, and DocStoreError "query" when run
// a unique index has one document per value: query each value
await todos.queryIds({ eq: [["a", "b"]] });
// type error, and DocStoreError "query" when run
// to read documents by id, use getMany
```

### Counts

```ts
await todos.count({ index: "open", eq: [false] }); // => 2
await todos.count({ index: "byTag" });
// => 3, entries, not documents
await todos.count({ index: "open", limit: 1 });
// => 1, count stops at limit
```

### Entries

An entry already holds the values its index orders by. `queryEntries` returns them with each id, typed from `by`, and reads no document. An entry of an index with `include` also has `fields` ([Included fields](#included-fields)); other entries have no `fields` key.

```ts
await todos.queryEntries({ index: "open", eq: [false] });
// => { entries: [{ id: "c", values: [false, 2] },
//      { id: "a", values: [false, 3] }] }
await todos.queryEntries({ lt: "b" });
// => { entries: [{ id: "a", values: ["a"] }] }, a row's one
// value is its id
```

Group on the values without reading documents.

```ts
const perTag = new Map<string, number>();
const { entries } = await todos.queryEntries({ index: "byTag" });
for (const { values: [tag] } of entries)
	perTag.set(tag, (perTag.get(tag) ?? 0) + 1);
// perTag => Map { "home" => 2, "shop" => 1 }
```

To show one page of several ranges in one order, put a list in `eq`: see [Several values of a field](#several-values-of-a-field).

### Value order

```ts
// null < false < true < numbers < strings, and -0 equals 0
// strings order by UTF-8 bytes, so "a" < "a\u0000b" < "aa"
await users.putMany([
	{ id: "x1", email: "a" },
	{ id: "x2", email: "a\u0000b" },
	{ id: "x3", email: "aa" }
]);
await users.queryIds({ index: "byEmail", lte: "a" });
// => { ids: ["x1"] }
await users.queryIds({ index: "byEmail", gt: "a", lt: "ab" });
// => { ids: ["x2", "x3"] }
```

## Snapshots

`view` runs its body once against one state of the database, whatever any tab writes meanwhile.

```ts
const { page, total } = await todos.view(async (snap) => ({
	page: await snap.queryIds({ index: "open", limit: 2 }),
	total: await snap.count({ index: "open" }),
	// the same state as page
}));
// snap has seq, indexes, get, getMany, query, queryIds,
// queryEntries, and count
// changes events with a seq at or below snap.seq are in the
// snapshot, later ones are not
// todos.query, todos.queryIds, todos.queryEntries, and
// todos.count each run a view with one read, and so do the
// docs, first and count of a where query
```

```ts
await todos.view(async (snap) => [...snap.indexes.keys()]);
// => ["open"]
// the declared indexes this snapshot can read: one that is
// building, failed, or redefined by a newer schema is left
// out, so an index read planned over these does not throw
```

A snapshot reads only. It does not see a write, a `clear`, or a schema change made after it began.

```ts
await todos.view(async (snap) => {
	await todos.delete("a");
	return snap.get("a"); // => { id: "a", ... }
});
```

## Changes

`changes` reports every change to the collection's documents in kv seq order, from this handle, other handles, and other tabs. To keep the result of a query up to date, use [`watch`](#live-queries), which is built on it.

```ts
const stop = todos.changes((event) => {
	// changes has one entry per document
	if (event.kind === "append") console.log(event.changes);
	// what you hold may be stale
	if (event.kind === "gap") console.log("read again");
	// the last event
	if (event.kind === "closed") console.log("kv closed:", event.reason); // "close" or "destroyed"
});
await todos.put(todo); // the listener saw it before put resolved
stop();
```

```ts
await todos.put({ ...todo, done: true });
// changes => [{ id: "t1", deleted: false, doc: { id: "t1", ...,
//            done: true } }]
await todos.delete("t1");
// changes => [{ id: "t1", deleted: true }], with no doc
// an event's docs are parsed together when you first read one, so
// reading only id and deleted costs no JSON.parse
```

**Note.** A gap means kv skipped records a flush folded, the collection was cleared or dropped, or a kv range delete covered its documents. A write of index entries alone, such as a backfill, and a catalog write that keeps the collection's id send no event, and a listener that throws is logged and skipped.

`before(index)` gives the entries a document had in an index before the change, as `queryEntries` returns them: none when it did not exist or was not in the index. With the entries before and the document after, a count kept from an index follows each change without a read, as `watchCount` does.

```ts
await todos.modify("t1", (t) => ({ ...t, done: true }));
// changes[0].before("open") => [{ id: "t1", values: [false, 0] }]
// changes[0].doc => { id: "t1", ..., done: true }
```

**Note.** `before` reads nothing, and a write stores nothing for it. It takes the index entries the write removed and added, which kv's record already holds, and the document after the change for an index the write left alone. It takes a sorted or multi index that is not unique and includes no field. A write replaces the value of a text entry or of an entry with included fields in place, and the key of a unique entry does not name its document, so their ops cannot say what the document was: `before` throws `"query"` for them. `open` holds every todo, so an empty `before("open")` means the write created it. Follow the feed from a snapshot, as below, so that no change is counted twice.

To follow the whole collection yourself with no hole and no repeat, subscribe first, read a snapshot, then apply only events above `snap.seq`. Hold the events that arrive while a snapshot loads, and read again on a gap.

```ts
const rows = new Map<string, Todo>();
let seen = 0;
let held: CollectionChange<Todo>[] | undefined;
```

```ts
const apply = (event: CollectionChange<Todo>) => {
	if (held) held.push(event);
	else if (event.kind === "gap") void load();
	else if (event.kind === "append" && event.seq > seen) {
		for (const c of event.changes) {
			if (c.deleted) rows.delete(c.id);
			else rows.set(c.id, c.doc!);
		}
	}
};
```

```ts
async function load() {
	held = [];
	await todos.view(async (snap) => {
		rows.clear();
		for (const t of (await snap.query({})).docs)
			rows.set(t.id, t);
		seen = snap.seq;
	});
	const replay = held;
	held = undefined;
	replay.forEach(apply);
}
```

```ts
// subscribe before the first read, so no event falls between them
todos.changes(apply);
await load();
```

## Schema versions

Open compares the declared `version` with the stored one, in one kv transaction. A higher version stores the new schema, deletes the keys of removed indexes and dropped collections in the same transaction, and builds new indexes.

```ts
const v2 = defineSchema({
	version: 2,
	collections: {
		todos: schema.collections.todos.index("byCreated", "createdAt"),
		users: schema.collections.users,
	},
});
await openDocStore({ name: "app", ...v2 });
// resolves once byCreated is ready or failed
await todos.put(todo);
// a v1 handle keeps byCreated up to date too
// a backfill cut short by a closed tab resumes on the next open
```

To delete a collection and its documents, name it in `drop`. A collection you only leave out keeps its documents for a later schema.

```ts
const v3 = defineSchema({
	version: 3,
	collections: { todos: v2.collections.todos },
	drop: ["users"],
	// a name not stored is ignored. Declared again later, it starts
	// empty
});
await openDocStore({ name: "app", ...v3 });
await users.get("u1");
// throws DocStoreError "schema" on a v1 or v2 handle
// a name cannot be both declared and dropped
```

```ts
await openDocStore({ name: "app", ...schema });
// a lower version uses the stored catalog unchanged
await openDocStore({ name: "app", ...v3, collections: { todos: collection<Todo>() } });
// throws DocStoreError "schema"
// the same version must declare the stored indexes, and drop
// nothing still stored
```

A backfill that meets a unique conflict, or a value an index cannot hold, marks the index failed.

```ts
await todos.putMany([
	{ ...todo, id: "d1" },
	{ ...todo, id: "d2" }
]);
// same title
const v4 = defineSchema({
	version: 4,
	collections: {
		todos: v3.collections.todos.unique("byTitle", "title"),
	},
});
const todos4 = (await openDocStore({ name: "app", ...v4 })).collection("todos");
await todos4.query({ index: "byTitle" });
// throws DocStoreError "index-failed"
// err.ids names the documents. Fix them, then bump the version to
// rebuild
```

**Note.** `todos.indexes` follows this handle's schema. A query on an index that a newer schema redefined throws `"schema"`. A changed `include` redefines its index, which is rebuilt like a new one.

## Storage quota

Documents and index entries count against the origin's storage quota. Answer kv's `onStorageFull`, as kv's [Storage quota](../kv/README.md#storage-quota) explains.

```ts
const store = await openDocStore({ name: "app", ...schema });
// a cache your app can fetch again
const users = store.collection("users");

store.db.onStorageFull(async () => {
	// kv can ask again before the space is free, so skip an
	// empty collection. Clearing one still sends every changes
	// listener a gap.
	if ((await users.queryIds({ limit: 1 })).ids.length > 0)
		await users.clear();
});
```

**Note.** `clear` frees space with one kv range delete once compaction rewrites the files. `delete` and `deleteMany` remove one key at a time, and kv frees those bytes late.

## Errors

Every error this package throws on purpose is a `DocStoreError` with a `code`. kv's errors, such as `ConstraintError`, `ClosedError`, `CommitError`, and `CorruptDatabaseError`, pass through unchanged.

```ts
try {
	await users.put({ id: "u2", email: "ada@example.com" });
} catch (err) {
	if (err instanceof DocStoreError && err.code === "unique")
		err.ids; // => ["u2", "u1"], incoming then owner
}
```

| Error | When | What to do |
|---|---|---|
| `"schema"` | The stored catalog and this schema disagree, the catalog has another format (open a new database name after an upgrade that changes it), the catalog lacks the collection, or a queried index is still building. Or the schema is malformed: a `version` that is not an integer of at least 1, a collection or index name that is not a letter or `_` followed by letters, digits or `_` or is one `Object.prototype` holds, such as `toString`, a `by` or `include` that breaks its limits, or a name both declared and dropped. | Open with the newer schema, or bump `version`. Query a building index again later. Fix or rename what the message names. |
| `"unique"` | Two documents would share a unique value. | Change or delete one of `ids`. |
| `"index-failed"` | An index read uses an index whose backfill failed. | Fix the documents in `ids`, then bump `version`. |
| `"query"` | A `where`, `orderBy`, `limit`, `offset` or index read is malformed. | Fix the query. |
| `"cursor"` | `after` is not a cursor, belongs to another range, or predates a redefinition of its index. | Query again without `after`. |
| `"document"` | A value that is not a JSON object, a bad or repeated id, a changed id, a `modifyMany` result of the wrong length, or a value an index cannot hold. | Fix the document. Nothing was stored. |
| `"invalid"` | A validator rejected a document: `issues` lists why, and `ids` names it if it has a string id. Or a validator returned a Promise. | Fix the document, or use a synchronous validator. Nothing was stored. |
| `ConstraintError` | A write passes kv's batch limit, or a query value makes a range bound over kv's 8 KiB + 1 limit. | Split the write, or shorten the query value. |
| `ClosedError` | The kv handle closed. A `watch` gets it in `error`, and `changes` as its last event. | Open the store again. |

## Limits

```ts
await todos.put({ ...todo, id: "x".repeat(1025) });
// throws DocStoreError "document", over 1,024 UTF-8 bytes
await todos.put({ ...todo, id: "\uD800" });
// throws DocStoreError "document", a lone surrogate
await users.put({ id: "u6", email: "x".repeat(9000) });
// throws DocStoreError "document", over 8 KiB of index key
const tags = Array.from({ length: 1001 }, (_, i) => `t${i}`);
await todos.put({ ...todo, tags });
// throws DocStoreError "document", over 1,000 distinct elements
// in an array field
// a write throws DocStoreError "document" over a document whose
// delete would pass 8 MiB, counting its row and its entries in
// every index at 256 bytes plus the key each; an index added
// later fails over one whose entries in it, or whose delete
// with them, would
const days = Array.from({ length: 33 }, (_, i) => i);
await todos.queryIds({ index: "open", eq: [[false, true], days] });
// throws DocStoreError "query", 2 x 33 combinations in eq,
// over 64
// a write call is one kv batch of at most 8 MiB, counting keys,
// values, and 256 bytes per op
// kv has no separate cap on the number of ops
const big = Array.from({ length: 9000 }, (_, i) => ({
	...todo,
	id: `big${i}`,
	title: "x".repeat(1000)
}));
await todos.putMany(big); // throws ConstraintError
```

## Types

The package exports these types. A `T` is a document type, `Ix` a collection's declared indexes, and `In` what a write takes, which differs from `T` only with a [validator](#validators).

| Type | What it is |
|---|---|
| `Schema` | What `defineSchema` returns: `version`, `collections` and `drop`. |
| `DocStoreOptions` | What `openDocStore` takes: a schema's fields, and either `name` with kv's other open options, or `db`. |
| `CollectionDecl<T, Ix, In>` | What `collection` and each `index`, `unique` and `text` call return. |
| `DocStore<S>` | What `openDocStore` returns: `db`, `collection(name)`, `whenIdle()` and `close()`. |
| `Collection<T, Ix, In>` | A collection handle: `name`, `indexes`, and the queries, reads, writes, `view` and `changes` of this page. |
| `CollectionSnapshot<T, Ix>` | The `snap` that `view` hands its body. |
| `IndexesOf<S, C>` | The declared indexes of collection `C` of schema `S`. |
| `IndexInfo` | What `indexes.get(name)` returns: `kind` (`"sorted"`, `"multi"` or `"text"`), `by`, `unique`, and `text` or `include` when the index has them. |
| `Query<T>` | What `where` and `orderBy` return: a query, with `docs`, `first`, `count`, `watch`, `watchCount` and `explain`. |
| `Where<T>`, `Cond<V>`, `Field<T>` | What `where` takes, the condition on one field of value type `V`, and a field or dot path that `where` and `orderBy` accept. |
| `Plan` | How one read goes. `explain` returns one for `docs` and one for `count`. |
| `IndexQuery<T, Ix>` | Everything `query`, `queryIds`, `queryEntries` and `count` accept. |
| `Page<T>`, `IdPage`, `EntryPage` | What `query`, `queryIds` and `queryEntries` return: `docs`, `ids` or `entries`, and `next` when more follow. |
| `IndexEntry` | One entry: `id`, `values`, and `fields` for an index with `include`. |
| `Cursor` | The opaque string of `next` and `after`. |
| `CollectionChange<T, Ix>`, `DocChange<T, Ix>` | An event of `changes`, and one document's change in an `"append"` event. |
| `DocStoreErrorCode` | The type of a `DocStoreError`'s `code`: the codes of the [errors](#errors) table above. |
| `JsonDoc`, `Scalar` | A document: a JSON object with a string `id`. An index value: `null`, a boolean, a number or a string. |
