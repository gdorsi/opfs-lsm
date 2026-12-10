# @opfs-lsm/docstore

Typed JSON documents on [`@opfs-lsm/kv`](../kv/README.md), with indexes and live queries that every tab shares.

```sh
pnpm add @opfs-lsm/docstore @opfs-lsm/kv
```

```ts
import { collection, openDocStore } from "@opfs-lsm/docstore";

type Todo = { id: string; title: string; done: boolean; createdAt: number; tags: string[] };
type User = { id: string; email?: string };

const store = await openDocStore({
	name: "app", // every tab that opens "app" shares it
	version: 1, // raise it when a collection or an index changes
	collections: {
		todos: collection<Todo>()
			.index("open", ["done", "createdAt"])
			.index("byTag", "tags[]")
			.text("search", "createdAt", "title"),
		users: collection<User>().unique("byEmail", "email"),
	},
});
const todos = store.collection("todos");
const users = store.collection("users");
```

A document is a JSON object with a string `id`. Declare its type with `type`: an `interface`, a `Date`, a `Map` or a class is a type error.

`defineSchema({ version, collections })` declares a schema apart, to spread into `openDocStore({ name, ...schema })`. `store.db` is the kv handle, to share with [`@opfs-lsm/yjs`](../yjs/README.md) or [`@opfs-lsm/automerge`](../automerge/README.md). `store.close()` closes it.

## Writes

```ts
await todos.put({ id: "t1", title: "Buy milk", done: false, createdAt: 1, tags: ["home"] }); // upsert
await todos.putMany([t2, t3]); // one transaction: every document lands or none does
await todos.get("t1"); // => { id: "t1", ... }, or undefined
await todos.getMany(["t1", "t9"]); // => [{ id: "t1", ... }, undefined]

await todos.delete("t1"); // => true if it existed
await todos.deleteMany(["t2", "t3"]); // => how many existed
await todos.clear(); // every document, in one write

await store.batch((b) => {
	b.collection("todos").putMany([t4]);
	b.collection("users").deleteMany(["u9"]);
}); // one transaction across collections: every write lands or none does
```

A batch's body runs synchronously, with one `putMany`, `modifyMany` or `deleteMany` per collection.

## Updates

`modify` reads, runs `fn`, and writes with no write from any tab in between. `fn` may run more than once, so keep it pure.

```ts
await todos.modify("t1", (t) => ({ ...t, done: true })); // => the new document, or undefined if none
await todos.modifyMany(["t1", "t2", "t3"], ([t1]) => [
	t1 && { ...t1, done: false },
	null, // deletes t2
	undefined, // leaves t3
]);
```

## Validators

Pass a [Standard Schema](https://standardschema.dev) validator, such as zod, valibot or arktype, in place of a type. Every write goes through it, and reads return its output.

```ts
import { z } from "zod";

const Task = z.object({ id: z.string(), title: z.string().min(1), done: z.boolean().default(false) });
const store = await openDocStore({ name: "app", version: 1, collections: { tasks: collection(Task) } });

await store.collection("tasks").put({ id: "t1", title: "" });
// throws DocStoreError "invalid", and nothing is stored
```

A validator must be synchronous. Validators are not stored, so a change to one needs no `version` bump.

## Queries

```ts
const open = todos.where({ done: false }).orderBy("createdAt", "desc");

await open.docs();
await open.limit(20).offset(20).docs(); // the second page
await open.first();
await open.count(); // ignores orderBy, limit and offset
```

`where` takes one condition per field, and a document must fit all of them. A field can be a dot path, such as `"meta.due"`.

```ts
todos.where({ done: false }); // a value
todos.where({ createdAt: [1, 3] }); // one of these values
todos.where({ createdAt: { gte: 2, lt: 5 } }); // a range: gt, gte, lt, lte
todos.where({ tags: "home" }); // an array that holds "home"
todos.where({ title: { match: "milk" } }); // the words a text index finds
todos.where({ tags: undefined }); // no condition, for a filter the user left empty
users.where({ email: null }); // null or missing
```

A query reads through the declared index that fits it, or else every document. An index fits when its fields start with the ones `where` gives a value, then the field it bounds or orders by. `explain()` shows the choice and reads nothing.

```ts
open.explain().docs;
// => { kind: "index", index: "open", ranges: 1, ordered: true, exact: true }
todos.orderBy("title").explain().docs;
// => { kind: "scan", ranges: 1, ordered: false, exact: true }, no index is ordered by title
```

Values sort as `null < false < true < numbers < strings`. A missing field sorts as `null`.

## Live queries

`watch` calls `next` after a first read, then each time the result changes, from a write in any tab.

```ts
const stop = todos
	.where({ done: false })
	.orderBy("createdAt", "desc")
	.limit(50)
	.watch(
		(docs) => render(docs),
		(err) => console.error(err), // the watch ended, as on store.close()
	);
const stopCount = todos.where({ done: false }).watchCount((n) => console.log(n));

stop();
stopCount();
```

A document that did not change is the same object as in the previous result, so a keyed list redraws only the rows that changed. The [Overview](../../README.md) wraps a query for React.

## Indexes

| Declaration | Entries |
|---|---|
| `.index("open", ["done", "createdAt"])` | One per document, ordered by its fields, then by id. |
| `.index("byTag", "tags[]")` | One per distinct element of the array. Only the first field can end in `[]`. |
| `.unique("byEmail", "email")` | As `index`, and no two documents share a value. A document missing a field has no entry. |
| `.text("search", "createdAt", "title")` | Ordered by `createdAt`, with the lowercased words of `title` for `match`. |
| `.index("list", ["done", "createdAt"], { include: ["title"] })` | Each entry also holds `title`, which `queryEntries` returns without reading the document. |

`by` takes a field, a dot path of up to four segments, or a list of up to 8 fields.

## Index reads

`query`, `queryIds`, `queryEntries` and `count` read one index by name. Use them to page with a cursor, match a prefix, or list entries without their documents.

```ts
const first = await todos.query({ index: "open", eq: [false], limit: 20 });
// => { docs: [...], next }
const second = await todos.query({ index: "open", eq: [false], limit: 20, after: first.next });
// next is undefined on the last page

await todos.queryIds({ index: "open", eq: [false], gt: 10, reverse: true });
// => { ids: [...] }. eq fixes the first fields, gt, gte, lt and lte bound the next one
await users.queryIds({ index: "byEmail", startsWith: "ada@" });
await todos.queryEntries({ index: "open", eq: [false] });
// => { entries: [{ id: "c", values: [false, 2] }, ...] }, no document read
await todos.count({ index: "byTag", eq: ["home"] });
```

Without `index`, a read goes through the documents in id order.

## Snapshots

`view` runs its body against one state of the database, whatever any tab writes meanwhile.

```ts
const { page, total } = await todos.view(async (snap) => ({
	page: await snap.query({ index: "open", limit: 20 }),
	total: await snap.count({ index: "open" }),
}));
```

## Changes

`changes` reports each change to the collection's documents, from every tab, in order. To keep a query's result, use `watch`, which is built on it.

```ts
const stop = todos.changes((event) => {
	if (event.kind === "append") for (const c of event.changes) console.log(c.id, c.deleted, c.doc);
	if (event.kind === "gap") reload(); // events were skipped: read again
	if (event.kind === "closed") console.log(event.reason); // "close" or "destroyed", the last event
});
```

To mirror the whole collection, subscribe first, then read a `view`, and apply only the events whose `seq` is above `snap.seq`.

## Schema versions

Open compares `version` with the stored one. A higher version stores the new schema and builds new indexes from the stored documents.

```ts
const store = await openDocStore({
	name: "app",
	version: 2,
	collections: {
		todos: collection<Todo>()
			.index("open", ["done", "createdAt"])
			.index("byTag", "tags[]")
			.text("search", "createdAt", "title")
			.index("byCreated", "createdAt"), // new: built on open
	},
	drop: ["users"], // deletes users and its documents
});
```

- A collection you leave out keeps its documents. Name it in `drop` to delete them.
- A lower version opens with the stored schema, unchanged.
- The same version with other indexes throws `DocStoreError "schema"`.
- A new index that meets a duplicate unique value fails. Reading it throws `"index-failed"` with the `ids`. Fix those documents, then raise `version`.

## Storage quota

Documents count against the origin's quota. Free space in kv's `onStorageFull`, as [kv's Storage quota](../kv/README.md#storage-quota) explains.

```ts
store.db.onStorageFull(async () => {
	// a cache the app can fetch again. kv may ask again, so skip it once empty
	if ((await cache.queryIds({ limit: 1 })).ids.length > 0) await cache.clear();
});
```

## Errors

docstore throws a `DocStoreError` with a `code`. kv's errors, such as `ClosedError` and `ConstraintError`, pass through.

```ts
try {
	await users.put({ id: "u2", email: "ada@example.com" });
} catch (err) {
	if (err instanceof DocStoreError && err.code === "unique") err.ids; // => ["u2", "u1"]
}
```

| `code` | When |
|---|---|
| `"schema"` | The stored schema and this one disagree, or the schema is malformed. |
| `"unique"` | Two documents would share a unique value. |
| `"index-failed"` | A read uses an index whose build failed. |
| `"query"` | A query or index read is malformed. |
| `"cursor"` | `after` does not belong to this read. |
| `"document"` | Not a JSON object, a bad or changed id, or a value an index cannot hold. Nothing was stored. |
| `"invalid"` | A validator rejected the document. Nothing was stored. |

## Limits

- An id is at most 1,024 UTF-8 bytes, and an index key at most 8 KiB.
- An indexed array holds at most 1,000 distinct elements.
- A write call is one kv batch of at most 8 MiB, counting 256 bytes per op. A larger one throws `ConstraintError`, so split it.
