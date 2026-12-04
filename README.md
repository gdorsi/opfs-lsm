# opfs-lsm

A database for web apps that lives in the browser. Every tab of your site shares it, and sees the other tabs' writes as they happen.

> [!WARNING]
> opfs-lsm is under heavy development. Storage is fault-tolerant and heavily tested, so try it, and [tell us what you find](https://github.com/gdorsi/opfs-lsm/issues).

| You use | Install |
|---|---|
| Your own data model | [docstore](packages/docstore): typed documents, indexes and live queries |
| TanStack DB | [@opfs-lsm/tanstack-db](packages/tanstack-db), in place of `indexedDBCollectionOptions` |
| TanStack Query | [@opfs-lsm/tanstack-query](packages/tanstack-query), in place of `experimental_createQueryPersister` |
| Yjs | [@opfs-lsm/yjs](packages/yjs), in place of `y-indexeddb` |
| Automerge | [@opfs-lsm/automerge](packages/automerge), in place of `IndexedDBStorageAdapter` |
| Your own storage layer | [kv](packages/kv): ordered bytes, batches and snapshots |

## Quick start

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

Each write is one transaction. The other tabs see it a moment after its ack.

```ts [actions.ts]
import { todos } from "./db";

export const add = (title: string) =>
	todos.put({ id: crypto.randomUUID(), title, done: false, created: Date.now() });

// reads and writes with no write from another tab in between
export const toggle = (id: string) => todos.modify(id, (todo) => ({ ...todo, done: !todo.done }));
```

`watch` keeps a query's result up to date when any tab writes.

```tsx [React]
import type { JsonDoc, Query } from "@opfs-lsm/docstore";
import { useMemo, useSyncExternalStore } from "react";
import { todos } from "./db";

function useQuery<T extends JsonDoc>(query: Query<T>): T[] {
	const store = useMemo(() => {
		let rows: T[] = [];
		return {
			subscribe: (onChange: () => void) =>
				query.watch((next) => {
					rows = next;
					onChange();
				}),
			snapshot: () => rows,
		};
	}, [query]);
	return useSyncExternalStore(store.subscribe, store.snapshot);
}

const open = todos.where({ done: false }).orderBy("created");

export function OpenTodos() {
	const rows = useQuery(open);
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

await open.limit(20).docs();
await open.count();
const stop = open.watch((rows) => console.log(rows));
```

Where the browser lacks an API that kv needs, `openDocStore` and kv's `openDb` reject with `StorageUnavailableError`. They never fall back to memory.

```ts
import { StorageUnavailableError } from "@opfs-lsm/kv";

const store = await openDocStore({ name: "app", version: 1, collections }).catch((err) => {
	if (err instanceof StorageUnavailableError) return undefined; // run without local data
	throw err;
});
```

## How it works

<!-- figure: stack -->

- A write is one row of a log in IndexedDB. Its commit is the ack.
- A SharedWorker moves the log into sorted files in OPFS, and merges them in the background.
- Each tab reads the files itself, and hears the other tabs' writes on a BroadcastChannel.

A power loss can lose the last acked writes, never one from the middle. After a crash the database holds every write up to some point and none after it.

## More

- [Browser support](docs/browser-support.md): Chrome 93, Firefox 114 and Safari 26
- Example apps: [LinearLite](examples/linearlite-docstore), [LinearLite on TanStack DB](examples/linearlite-tanstackdb), [Whiteboard](examples/whiteboard-yjs) and [Notes](examples/notes-manager-automerge)
- [CONTRIBUTING.md](CONTRIBUTING.md): setup, tests, benchmarks and releases
- Questions and bugs: [GitHub issues](https://github.com/gdorsi/opfs-lsm/issues)

## License

MIT
