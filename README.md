# opfs-lsm

opfs-lsm stores your web app's data in the browser, in place of IndexedDB or SQLite. Every tab of your site shares one database and sees the writes of the other tabs as they happen. In batches of 1,000, it writes 17× faster than IndexedDB, and it reads a key 45× faster.

> [!WARNING]
> opfs-lsm is still under heavy development.
>
> We want it to be the building block for the best UX in web apps, and still ironing the fundamental details.
>
> Still, storage is fault-tolerant and heavily tested, so if you want to play around, feedback is very welcome!

Here it is with docstore, its document store. An app starts with its collections and the indexes its queries read through, in `db.ts`.

```sh
pnpm add @opfs-lsm/docstore @opfs-lsm/kv
```

```ts [db.ts]
import { collection, openDocStore } from "@opfs-lsm/docstore";

export type Todo = { id: string; title: string; done: boolean; created: number };

const store = await openDocStore({
	name: "app", // every tab that opens "app" shares it
	version: 1, // raise it when a collection or an index changes
	collections: {
		// "open todos, oldest first" reads through this index
		todos: collection<Todo>().index("byDone", ["done", "created"]),
	},
});

export const todos = store.collection("todos");
```

A query says which documents it wants and in which order. docstore picks the index that fits it, and `watch` keeps the result up to date when any tab writes.

```tsx [React]
import type { JsonDoc, Query } from "@opfs-lsm/docstore";
import { useState, useSyncExternalStore } from "react";
import { todos } from "./db";

// A query's result as a React external store, undefined until the first read
class Watched<T extends JsonDoc> {
	readonly #query: Query<T>;
	#rows: T[] | undefined;

	constructor(query: Query<T>) {
		this.#query = query;
	}

	// Arrow functions, because React calls them without `this`
	subscribe = (onChange: () => void) =>
		this.#query.watch((rows) => {
			this.#rows = rows;
			onChange();
		});
	snapshot = () => this.#rows;
}

const open = todos.where({ done: false }).orderBy("created");

export function OpenTodos() {
	// One instance per component, so each keeps its own rows
	const [watched] = useState(() => new Watched(open));
	// Reads byDone, then again on each write that changes the result, from any tab
	const rows = useSyncExternalStore(watched.subscribe, watched.snapshot) ?? [];
	return (
		<ul>
			{rows.map((todo) => (
				<li key={todo.id}>{todo.title}</li>
			))}
		</ul>
	);
}
```

```ts [JavaScript]
import { todos } from "./db";

const open = todos.where({ done: false }).orderBy("created");

await open.limit(20).docs(); // one read
await open.count();
open.explain().docs;
// => { kind: "index", index: "byDone", ranges: 1, ordered: true, exact: true }

// Called after the first read, then on each write that changes the result, from any tab
const stop = open.watch((rows) => console.log(rows));
```

Write from anywhere. Each call is one transaction, and the other tabs see it a moment after its ack.

```ts [actions.ts]
import { todos } from "./db";

export const add = (title: string) =>
	todos.put({ id: crypto.randomUUID(), title, done: false, created: Date.now() });

// Reads and writes in one transaction, so no other tab writes in between
export const toggle = (id: string) => todos.modify(id, (todo) => ({ ...todo, done: !todo.done }));
```

If the browser lacks an API that kv needs, `openDocStore` rejects with kv's `StorageUnavailableError`, as kv's own `openDb` does. kv never falls back to memory. A private window of Safari or Firefox refuses OPFS, and there the store opens with its rows in IndexedDB, which the browser deletes when the window closes.

```ts [db.ts]
import { openDocStore } from "@opfs-lsm/docstore";
import { StorageUnavailableError } from "@opfs-lsm/kv";

// collections as in the db.ts above
const store = await openDocStore({ name: "app", version: 1, collections }).catch((err) => {
	if (err instanceof StorageUnavailableError) return undefined; // run without local data
	throw err;
});
```

## Start here

- [How it works](docs/how-it-works.md): one write, from a tab to the disk and to the other tabs
- [Benchmarks](docs/benchmarks.md): against IndexedDB, SQLite, and Dexie, with the bundle size
- [Browser support](docs/browser-support.md): the minimum version in each browser

## What you'll learn, in order

1. [docstore](packages/docstore): schemas, indexes, queries, live results, and the change feed
2. [kv](packages/kv): bytes in key order, batches, snapshots, and the reserve for a full disk
3. [Engine design](docs/design.md): the files on disk, the protocols, and the invariants

## Examples and help

- Adapters, to keep a library's API on opfs-lsm: [TanStack DB](packages/tanstack-db), [Yjs](packages/yjs), and [Automerge](packages/automerge)
- Example apps: [LinearLite](examples/linearlite-docstore), [LinearLite on TanStack DB](examples/linearlite-tanstackdb), [Whiteboard](examples/whiteboard-yjs), and [Notes](examples/notes-manager-automerge)
- [CONTRIBUTING.md](CONTRIBUTING.md) covers setup, tests, benchmarks, and releases
- Ask a question or report a bug on [GitHub](https://github.com/gdorsi/opfs-lsm/issues)

## License

MIT
