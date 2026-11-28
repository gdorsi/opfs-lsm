# opfs-lsm

opfs-lsm stores your web app's data in the browser, in place of IndexedDB or SQLite. Every tab of your site shares one database and sees the writes of the other tabs as they happen. In batches of 1,000, it writes 17× faster than IndexedDB, and it reads a key 45× faster.

> [!WARNING]
> opfs-lsm is still under heavy development.
>
> We want it to be the building block for the best UX in web apps, and still ironing the fundamental details.
>
> Still, storage is fault-tolerant and heavily tested, so if you want to play around, feedback is very welcome!

Here it is under [TanStack DB](https://tanstack.com/db/latest/docs/overview). An app starts with its collections and the indexes its live queries load through, in `db.ts`.

```sh
pnpm add @opfs-lsm/tanstack-db @opfs-lsm/docstore @opfs-lsm/kv @tanstack/db @tanstack/react-db
```

```ts [db.ts]
import { collection, defineSchema, openDocStore } from "@opfs-lsm/docstore";
import { openDb } from "@opfs-lsm/kv";
import { docstoreCollectionOptions } from "@opfs-lsm/tanstack-db";
import { createCollection } from "@tanstack/db";

type Todo = { id: string; title: string; done: boolean; created: number };

const schema = defineSchema({
	version: 1, // raise it when a collection or an index changes
	collections: {
		// "open todos, oldest first" loads through this index
		todos: collection<Todo>().index("byDone", ["done", "created"]),
	},
});

const kv = await openDb({ name: "app" }); // every tab that opens "app" shares it
const store = await openDocStore(kv, schema);

export const todos = createCollection(
	docstoreCollectionOptions({
		collection: store.collection("todos"),
		syncMode: "on-demand", // load only the rows live queries ask for
	}),
);
```

A live query loads its own rows through the index that fits it. It updates when any tab writes.

```tsx [React]
import { eq, useLiveQuery } from "@tanstack/react-db";
import { todos } from "./db";

export function OpenTodos() {
	// Reads byDone, then again on each write, from any tab
	const { data } = useLiveQuery((q) =>
		q
			.from({ t: todos })
			.where(({ t }) => eq(t.done, false))
			.orderBy(({ t }) => t.created),
	);
	return (
		<ul>
			{data.map((todo) => (
				<li key={todo.id}>{todo.title}</li>
			))}
		</ul>
	);
}
```

```ts [JavaScript]
import { createLiveQueryCollection, eq } from "@tanstack/db";
import { todos } from "./db";

const open = createLiveQueryCollection((q) =>
	q
		.from({ t: todos })
		.where(({ t }) => eq(t.done, false))
		.orderBy(({ t }) => t.created),
);

// Called on each write, from any tab
open.subscribeChanges(() => console.log(open.toArray));
```

Write from anywhere. Each call is one transaction, and the other tabs see it a moment after its ack.

```ts [actions.ts]
import { todos } from "./db";

export const add = (title: string) =>
	todos.insert({ id: crypto.randomUUID(), title, done: false, created: Date.now() });

// Reads and writes in one transaction, so no other tab writes in between
export const toggle = (id: string) =>
	todos.utils.transact([id], ([todo]) => [todo && { ...todo, done: !todo.done }]);
```

If the browser lacks an API that kv needs, `openDb` rejects with `StorageUnavailableError`. kv never falls back to memory.

```ts [db.ts]
import { openDb, StorageUnavailableError } from "@opfs-lsm/kv";

const kv = await openDb({ name: "app" }).catch((err) => {
	if (err instanceof StorageUnavailableError) return undefined; // run without local data
	throw err;
});
```

## Start here

- [How it works](docs/how-it-works.md): one write, from a tab to the disk and to the other tabs
- [Use it well](docs/use-it-well.md): batches, one-step updates, indexes, and a full disk
- [Benchmarks](docs/benchmarks.md): against IndexedDB, SQLite, and Dexie, with the bundle size
- [Browser support](docs/browser-support.md): the minimum version in each browser

## What you'll learn, in order

1. [TanStack DB](packages/tanstack-db): on-demand sync and transactions
2. [docstore](packages/docstore): schemas, indexes, queries, and the change feed
3. [kv](packages/kv): bytes in key order, batches, snapshots, and the reserve for a full disk
4. [Engine design](docs/design.md): the files on disk, the protocols, and the invariants

## What people build with opfs-lsm

- **An issue tracker that stays fast at 100,000 issues.** Path: [TanStack DB](packages/tanstack-db) → [on-demand sync](packages/tanstack-db/README.md#on-demand-sync) → [LinearLite](examples/linearlite-tanstackdb).
- **Documents that several people edit.** Path: [Yjs](packages/yjs) → [Whiteboard](examples/whiteboard-yjs), or [Automerge](packages/automerge) → [Notes](examples/notes-manager-automerge).
- **A cache of server data that survives a reload.** Path: [TanStack Query](packages/tanstack-query).
- **Your own storage layer.** Path: [kv](packages/kv) → [docstore](packages/docstore) → [LinearLite on docstore](examples/linearlite-docstore).

## Check that opfs-lsm fits your app

Use another store in these cases:

- **Your users run browsers from before 2026.** kv needs SharedWorker, OPFS, and IndexedDB. [Browser support](docs/browser-support.md) lists what runs where.
- **Your app stores little and writes one record at a time.** IndexedDB writes a single awaited record about as fast, and it loads no SharedWorker and no wasm engine.
- **You need SQL.** opfs-lsm has no query language. docstore reads only through the indexes you declare in its schema.

## Examples and help

- Example apps: [LinearLite](examples/linearlite-tanstackdb), [LinearLite on docstore](examples/linearlite-docstore), [Whiteboard](examples/whiteboard-yjs), and [Notes](examples/notes-manager-automerge)
- [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, tests, benchmarks, and releases
- Ask a question or report a bug on [GitHub](https://github.com/gdorsi/opfs-lsm/issues)

## License

MIT
