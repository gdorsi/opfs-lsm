# @opfs-lsm/yjs

A [Yjs](https://docs.yjs.dev) provider on [`@opfs-lsm/kv`](../kv/README.md), shaped like y-indexeddb's `IndexeddbPersistence`.

```sh
pnpm add @opfs-lsm/yjs @opfs-lsm/kv yjs
```

```ts
import { openDb } from "@opfs-lsm/kv";
import { KvPersistence } from "@opfs-lsm/yjs";
import * as Y from "yjs";

const db = await openDb({ name: "notes" });
const doc = new Y.Doc();
const persistence = new KvPersistence(db, "note-1", doc);
await persistence.whenSynced;
```

Each update is one kv entry. After 500 entries and a second with no update, the entries of a doc merge into one.

```ts
new KvPersistence(db, "note-1", doc, { trimSize: 500, trimDelayMs: 1000 }); // the defaults
```

```ts
await persistence.flush(); // every update so far is acked
await persistence.destroy(); // detaches from doc, then flushes
await persistence.clearData(); // destroys it, then deletes this doc's updates
```

- A persistence loads once. To see other tabs' edits live, add a Yjs provider that syncs open tabs.
- Many docs can share one db. No persistence closes it, so close it after you destroy every persistence on it.
- An update over 64 MiB, the most kv stores in one value, rejects `flush` and `destroy` with `ConstraintError`.
