# @opfs-lsm/tanstack-db

A [TanStack DB](https://tanstack.com/db/latest/docs/overview) collection stored in an [`@opfs-lsm/docstore`](../docstore/README.md) collection. Writes from every tab arrive live.

```sh
pnpm add @opfs-lsm/tanstack-db @opfs-lsm/docstore @tanstack/db
```

```ts
import { collection, defineSchema, openDocStore } from "@opfs-lsm/docstore";
import { docstoreCollectionOptions } from "@opfs-lsm/tanstack-db";
import { createCollection } from "@tanstack/db";

type Todo = { id: string; title: string; done: boolean };
const store = await openDocStore({
	name: "app",
	version: 1,
	collections: { todos: collection<Todo>() },
});
const options = docstoreCollectionOptions({
	collection: store.collection("todos"),
});
const todos = createCollection(options);
todos.insert({ id: "1", title: "Buy milk", done: false });
// stored, and every tab on "app" sees it
```

## On-demand sync

`syncMode: "on-demand"` loads only the rows live queries ask for, through the docstore index that fits each query. Without one, a load reads every document.

```ts
type Issue = { id: string; status: number; modified: number };
const tracker = defineSchema({
	version: 1,
	collections: {
		issues: collection<Issue>().index("byStatus", ["status", "modified"]),
	},
});
const trackerStore = await openDocStore({ name: "tracker", ...tracker });
const issuesOptions = docstoreCollectionOptions({
	collection: trackerStore.collection("issues"),
	syncMode: "on-demand",
});
const issues = createCollection(issuesOptions);
```

```ts
import { createLiveQueryCollection, eq } from "@tanstack/db";

const status1 = createLiveQueryCollection((q) =>
	q.from({ i: issues }).where(({ i }) => eq(i.status, 1)),
);
// reads byStatus [1]
```

**Note.** Keep one type, plus `null`, in an indexed field. The index orders by type first, so `gt(i.status, 0)` misses a `status` stored as `true`.

## Transact

An update stores the row as this tab holds it, so the last write wins. `utils.transact` reads and writes in one docstore [`modifyMany`](../docstore/README.md#updates), with no write from another tab in between. To persist a manual TanStack transaction, call `todos.utils.acceptMutations(transaction)` from its `mutationFn`.

```ts
// merge may run more than once, so keep it pure
await todos.utils.transact(["1", "2", "9"], ([t1]) => [
	t1 && { ...t1, done: !t1.done },
	null,      // deletes 2
	undefined, // leaves 9
]);
todos.get("1"); // => { id: "1", title: "Buy milk", done: true }
```

## Closing

You own the store. `store.close()` closes its kv, which stops every collection on it, and later writes throw `ClosedError`. A store you opened on your own `db` leaves it open, and closing that `db` does the same.
