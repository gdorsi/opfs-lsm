# @opfs-lsm/kv

An ordered key-value store for the browser. Keys and values are bytes. Every tab of an origin shares one database, and a write survives a crash of its tab once its promise resolves.

```sh
pnpm add @opfs-lsm/kv
```

```ts
import { openDb } from "@opfs-lsm/kv";

const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b?: Uint8Array) => b && new TextDecoder().decode(b);

const db = await openDb({ name: "notes" }); // every tab that opens "notes" shares it
await db.put(enc("hello"), enc("world"));
dec(await db.get(enc("hello"))); // => "world"
```

The examples below use `enc` and `dec`.

## Open a database

```ts
import { destroyDb, openDb } from "@opfs-lsm/kv";

const db = await openDb({ name: "notes" }); // a name matches /^[A-Za-z0-9_-]{1,64}$/
await db.close(); // this tab's handle. Later calls throw ClosedError
await destroyDb("notes"); // every row and file, and closes every handle in every tab
```

| Option | Default | Meaning |
| --- | --- | --- |
| `name` | required | Tabs that pass the same name share one database. |
| `cacheBytes` | 256 MiB | SST blocks and Bloom filters this tab caches. |

Where the browser lacks a worker, OPFS or IndexedDB, as in Node, `openDb` rejects with `StorageUnavailableError`. It never falls back to memory. See [Browser support](../../docs/browser-support.md). A bundler that needs an explicit worker URL can import `@opfs-lsm/kv/shared-worker`.

## Reads and writes

```ts
const key = enc("hello");

await db.put(key, enc("world")); // resolves once the write is acked, with its seq
await db.get(key); // => Uint8Array, or undefined
await db.getMany([key, enc("missing")]); // => [Uint8Array, undefined], from one state
await db.getMany([key], (bytes) => dec(bytes)); // => ["world"], decoded without a copy
await db.delete(key);
```

- A key is at most 8 KiB, and a value at most 64 MiB.
- A returned key or value is a copy you may change. A copy of 65 bytes to 1 KiB shares its `ArrayBuffer` with others, so `slice()` it before you post, store or transfer it.
- A `decode` function reads the stored bytes. It must not change them or keep them.

## Batches

A batch is one atomic write with one ack, of at most 8 MiB. Its body runs synchronously.

```ts
await db.batch((tx) => {
  tx.put(enc("a"), enc("1"));
  tx.put(enc("b"), enc("2"));
  tx.delete(enc("c"));
  tx.deleteRange({ start: enc("tmp/"), endExclusive: enc("tmp0") }); // every key in the range
});
await db.batch((tx) => tx.deleteRange({})); // empties the database
```

## Read-modify-write

`update` reads `keys`, runs the body, and commits only if no other write landed in between, from any tab. Otherwise the body runs again, so keep it free of side effects.

```ts
const count = await db.update([enc("count")], ([current], tx) => {
  const next = Number(dec(current) ?? 0) + 1;
  tx.put(enc("count"), enc(String(next)));
  return next;
});
```

The body is synchronous. `tx.read(keys)` reads more keys in the same state.

## Range scans

```ts
import { prefixBound } from "@opfs-lsm/kv";

const users = prefixBound(enc("user/")); // { start: "user/", endExclusive: "user0" }

for await (const { key, value } of db.range(users)) {
  dec(key); // in byte order
}
db.range({ start: enc("user/2"), endExclusive: enc("user/3") });
db.range({ ...users, reverse: true, limit: 10, offset: 10 });
db.range({ ...users, valueContains: [enc("Ada")] }); // values that hold every pattern
db.range(); // every key
await db.count(users); // => what range would yield, with no copy
```

## Tuple keys

`@opfs-lsm/kv/tuple` encodes a tuple of `null`, booleans, finite numbers and strings as key bytes that sort the way the tuples sort.

```ts
import { decodeTuple, encodeTuple, tupleBounds } from "@opfs-lsm/kv/tuple";

await db.put(encodeTuple(["ada", 1]), enc("first"));
await db.put(encodeTuple(["ada", 2]), enc("second"));

for await (const { key } of db.range(tupleBounds(encodeTuple(["ada"])))) {
  decodeTuple(key).values; // => ["ada", 1], then ["ada", 2]
}
```

Fields sort as `null < false < true < numbers < strings`. Bound a tuple prefix with `tupleBounds`, not `prefixBound`, which would also match `["adam"]`.

## Snapshots

`view` runs its body against one state of the database, whatever any tab writes meanwhile.

```ts
const [user, posts] = await db.view(async (snap) => [
  await snap.get(enc("user/1")),
  await snap.count(prefixBound(enc("post/"))),
]);
```

`snap` has `get`, `getMany`, `range` and `count`, and `seq`, the last write it includes. `snap.rangeJoin(range, keyOf)` scans a range and reads the key `keyOf` returns for each entry, as an index entry points at its row.

## Changes

```ts
const stop = db.changes((event) => {
  if (event.kind === "append") for (const op of event.ops) console.log(op.type); // "put", "putLarge", "del" or "deleteRange"
  if (event.kind === "gap") reload(); // records were skipped: read again
  if (event.kind === "closed") console.log(event.reason); // "close" or "destroyed", the last event
});
```

Events come from every tab, once each, in seq order. Writes a tab issues in one turn can share one seq and one event. A write's own event arrives before its promise resolves. A `putLarge`, a value over 1 MiB, carries no value: `get` its key.

## Other tabs

Another tab sees a write a moment after its ack. `await db.sync()` catches up to every write acked before the call, from any tab.

## Storage quota

kv keeps a 24 MiB reserve file. When the browser refuses a write, kv deletes the reserve, writes again, and asks your handler to free space. kv never deletes a row itself.

```ts
const db = await openDb({ name: "log" });
// register in the turn openDb resolves
db.onStorageFull(async ({ bytes, need }) => {
  // keys start with a timestamp, so drop the oldest rows
  const goal = Math.min(need, bytes / 2);
  let freed = 0;
  for await (const { key, value } of db.range()) {
    if (freed >= goal) return db.batch((tx) => tx.deleteRange({ endExclusive: key }));
    freed += key.byteLength + value.byteLength;
  }
});
```

kv asks again until the reserve fits, so make the handler safe to run twice. With no handler, a refused write rejects with `StorageFullError`.

## Testing

```ts
import "fake-indexeddb/auto"; // Node has no IndexedDB
import { ingest, openHarnessDb } from "@opfs-lsm/kv/testing";

// in memory. Two opens of one name act as two tabs
const tabA = await openHarnessDb({ name: "notes", forceMemory: true });
const tabB = await openHarnessDb({ name: "notes", forceMemory: true });

await tabA.put(enc("k"), enc("v"));
await ingest(tabA); // flush and compact now
await tabB.sync();
dec(await tabB.get(enc("k"))); // => "v"
```

## Errors

Every error is an `OpfsLsmError` with a `code`, and keeps its class across the worker.

| Class | When | What to do |
| --- | --- | --- |
| `StorageUnavailableError` | The browser lacks a worker, OPFS, IndexedDB or WebAssembly, one of them failed to start, or another tab kept writing while `openDb` recovered the database. | Retry `openDb`, or run without local data. |
| `StorageFullError` | The origin is out of quota and the reserve is gone. | Free space. See [Storage quota](#storage-quota). |
| `CorruptDatabaseError` | A file does not decode or is gone. `openDb` or the read that needs the file rejects, and no data is dropped. | Open the database again. If it still rejects, `destroyDb(name)`. |
| `CommitError` | The WAL has a gap or a row that does not decode. | |
| `ConstraintError` | A name, key, value, batch or range is invalid or over a limit. | Fix the call. |
| `ClosedError` | The handle closed, by `close()`, `destroyDb` or the browser. | Open a new one. |
