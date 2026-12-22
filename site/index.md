---
layout: home
title: opfs-lsm
navbar: false
intro:
  title: Fast local storage for your web app
  menu:
    - text: Docs
      link: /guide/
    - text: Blog
      link: /blog/
    - text: GitHub
      link: https://github.com/gdorsi/opfs-lsm
  notice:
    title: Still under heavy development
    body: We want opfs-lsm to be the building block for the best UX in web apps, and we are still ironing out the fundamentals. Storage is fault-tolerant and heavily tested, so try it, and tell us what you find.
    link: https://github.com/gdorsi/opfs-lsm/issues
adapters:
  - name: TanStack DB
    detail: Live queries over collections, with the whole dataset in the browser.
    replaces: indexedDBCollectionOptions
    bench: "TanStack DB: cold load of 91,000 rows"
    slot: tanstack-db
    guide: /tanstack-db/
    example:
      name: LinearLite
      link: https://github.com/gdorsi/opfs-lsm/tree/main/examples/linearlite-tanstackdb
  - name: Yjs
    detail: Shared text and drawings, saved in the browser so they open offline and load faster.
    replaces: y-indexeddb
    bench: "Yjs: cold load of 500 notes"
    slot: yjs
    guide: /yjs/
    example:
      name: Whiteboard
      link: https://github.com/gdorsi/opfs-lsm/tree/main/examples/whiteboard-yjs
  - name: Automerge
    detail: Documents that merge edits from every device, saved in the browser so they open offline.
    replaces: IndexedDBStorageAdapter
    bench: "Automerge: cold load of 500 notes"
    slot: automerge
    guide: /automerge/
    example:
      name: Notes
      link: https://github.com/gdorsi/opfs-lsm/tree/main/examples/notes-manager-automerge
bench:
  - title: Against IndexedDB
    theirs: IndexedDB
    groups:
      - title: Opening a screen
        versus: docstore against Dexie
        stores: [docstore, Dexie]
        setup: A task tracker at 200,000 issues, timed to the last answer. Medians of 4 runs on an Apple M2 Pro
        note: The board asks for 6 reads as it opens, all started together. Read one at a time, the 11 screens of the full table are all faster on docstore in a warm tab. In a fresh tab 10 are faster, and the runs do not separate the other one.
        rows:
          - { measure: "A board, 6 reads at once, in a fresh tab", ours: 6.21 ms, theirs: 23.3 ms, ratio: 3.8× }
          - { measure: "The same board, read again", ours: 0.848 ms, theirs: 14.3 ms, ratio: 17× }
          - { measure: "An issue with its comments, in a fresh tab", ours: 2.81 ms, theirs: 2.79 ms, ratio: 0.99× ‡ }
          - { measure: "The same issue, read again", ours: 0.112 ms, theirs: 0.457 ms, ratio: 4.1× }
      - title: Writing a large workspace
        versus: docstore against Dexie
        stores: [docstore, Dexie]
        setup: The same tracker at 200,000 issues, its history written with no pause. Medians of 4 runs on an Apple M2 Pro
        note: The history is written faster than kv compacts, so a few batches wait for it. The slowest 0.1% of docstore's sync batches take 836 ms or more, against 54.3 ms on Dexie.
        rows:
          - { measure: "Import, mean of 310 batches of up to 1,000 rows", ours: 21.5 ms, theirs: 87.0 ms, ratio: 4.0× }
          - { measure: "Sync, mean of 7,536 batches of about 50 changes", ours: 3.39 ms, theirs: 13.3 ms, ratio: 3.9× }
          - { measure: "One edit", ours: 0.226 ms, theirs: 0.946 ms, ratio: 4.2× }
      - title: Your library on opfs-lsm
        versus: against each library's IndexedDB storage
        stores: [opfs-lsm, the IndexedDB option]
        setup: TanStack DB, y-indexeddb and automerge-repo's IndexedDB storage
        note: No frames dropped while typing, on any of the three. A Yjs keystroke takes 0.344 ms of the main thread on kv against 0.241 ms on y-indexeddb. The runs do not separate the two stores on an Automerge keystroke.
        rows:
          - { measure: "TanStack DB: cold load of 91,000 rows", ours: 147 ms, theirs: 848 ms, ratio: 5.8× }
          - { measure: "TanStack DB: bulk insert, 99,999 rows", ours: 147k rows/s, theirs: 12.5k rows/s, ratio: 12× }
          - { measure: "Yjs: cold load of 500 notes", ours: 72.0 ms, theirs: 234 ms, ratio: 3.3× }
          - { measure: "Yjs: reopening right after typing", ours: 22.4 ms, theirs: 17.5 ms, ratio: 0.78× }
          - { measure: "Automerge: cold load of 500 notes", ours: 251 ms, theirs: 363 ms, ratio: 1.4× }
          - { measure: "Automerge: reopening right after typing", ours: 71.1 ms, theirs: 67.6 ms, ratio: 0.95× }
      - title: Your own adapter on kv
        versus: kv against IndexedDB
        stores: [kv, IndexedDB]
        setup: Medians of 4 runs, 100,000 entries
        rows:
          - { measure: "Random writes, batches of 1,000", ours: 468k ops/s, theirs: 27.0k ops/s, ratio: 17× }
          - { measure: "Random point reads", ours: 549k ops/s, theirs: 16.6k ops/s, ratio: 33× }
          - { measure: "Single put, awaited one at a time", ours: 8.36k ops/s, theirs: 9.38k ops/s, ratio: 0.89× }
          - { measure: "Opening the database in a fresh tab", ours: 11.9 ms, theirs: 19.7 ms, ratio: 1.7× }
  - title: Against SQLite on OPFS
    theirs: SQLite
    groups:
      - title: Opening a screen
        versus: docstore against SQLite on OPFS
        stores: [docstore, SQLite on OPFS]
        setup: The same tracker at 200,000 issues, timed to the last answer. Medians of 4 runs on an Apple M2 Pro
        note: Read one at a time, docstore is faster than SQLite on 10 of the 11 screens in a fresh tab, and the runs do not separate the other one. In a warm tab it is faster on 7, slower on 1, at 0.70×, and the runs do not separate 3.
        rows:
          - { measure: "A board, 6 reads at once, in a fresh tab", ours: 6.21 ms, theirs: 10.1 ms, ratio: 1.6× }
          - { measure: "The same board, read again", ours: 0.848 ms, theirs: 1.51 ms, ratio: 1.8× }
          - { measure: "An issue with its comments, in a fresh tab", ours: 2.81 ms, theirs: 6.56 ms, ratio: 2.3× }
          - { measure: "The same issue, read again", ours: 0.112 ms, theirs: 0.282 ms, ratio: 2.5× }
      - title: Edits and sync
        versus: docstore against SQLite on OPFS
        stores: [docstore, SQLite on OPFS]
        setup: The same tracker at 200,000 issues, 600 people and 120 projects. Medians of 4 runs on an Apple M2 Pro
        note: SQLite waits for each commit to be crash-safe before returning, its default. docstore returns sooner, with Chrome's relaxed durability.
        rows:
          - { measure: "Opening the store in a fresh tab", ours: 30.2 ms, theirs: 30.7 ms, ratio: 1.0× ‡ }
          - { measure: "One edit", ours: 0.226 ms, theirs: 1.20 ms, ratio: 5.3× }
          - { measure: "Sync, mean of 7,536 batches of about 50 changes", ours: 3.39 ms, theirs: 17.1 ms, ratio: 5.0× }
          - { measure: "Import, mean of 310 batches of up to 1,000 rows", ours: 21.5 ms, theirs: 81.1 ms, ratio: 3.8× }
          - { measure: "Re-reading the 50 latest issues during the sync", ours: 0.424 ms, theirs: 0.621 ms, ratio: 1.5× }
      - title: Sync under open screens
        versus: TanStack DB live queries, docstore against SQLite
        stores: [docstore, SQLite]
        setup: The tracker through TanStack DB, both on demand, with four screens open as live queries while the sync batches land
        note: "Median frames dropped over 376 batches with the screens open: 0 on docstore, 45 on SQLite. SQLite waits for each commit to be crash-safe, its default; docstore doesn't."
        rows:
          - { measure: "Opening the collections in a fresh tab", ours: 15.4 ms, theirs: 61.1 ms, ratio: 4.0× }
          - { measure: "First answer: a project's backlog column", ours: 26.1 ms, theirs: 29.4 ms, ratio: 1.1× ‡ }
          - { measure: "First answer: the 50 latest issues", ours: 5.75 ms, theirs: 8.51 ms, ratio: 1.5× }
          - { measure: "A sync batch, four screens open", ours: 4.71 ms, theirs: 40.8 ms, ratio: 8.7× }
demo:
  count: 100,000
---

## Use one of the available adapters

Keep your library's API. Its adapter stores the data in opfs-lsm instead of IndexedDB.

<Adapters :adapters="$frontmatter.adapters" :charts="$frontmatter.bench">
<template v-slot:tanstack-db>

```sh
pnpm add @opfs-lsm/tanstack-db @opfs-lsm/docstore
```

```ts
import { docstoreCollectionOptions } from "@opfs-lsm/tanstack-db";

const store = await openDocStore({ name: "app", ...schema }); // [!code ++]
const todos = createCollection(
  indexedDBCollectionOptions({ db, name: "todos", getKey }), // [!code --]
  docstoreCollectionOptions({ collection: store.collection("todos") }), // [!code ++]
);
```

</template>
<template v-slot:automerge>

```sh
pnpm add @opfs-lsm/automerge @opfs-lsm/kv
```

```ts
import { kvStorage } from "@opfs-lsm/automerge";

const db = await openDb({ name: "notes" }); // [!code ++]
const repo = new Repo({
  storage: new IndexedDBStorageAdapter(), // [!code --]
  storage: kvStorage(db), // [!code ++]
});
```

</template>
<template v-slot:yjs>

```sh
pnpm add @opfs-lsm/yjs @opfs-lsm/kv
```

```ts
import { KvPersistence } from "@opfs-lsm/yjs";

const db = await openDb({ name: "notes" }); // [!code ++]
const doc = new Y.Doc();
const persistence = new IndexeddbPersistence("note-1", doc); // [!code --]
const persistence = new KvPersistence(db, "note-1", doc); // [!code ++]
await persistence.whenSynced;
```

</template>
</Adapters>

## Or use our document DB

<BenchClaim measure="A board, 6 reads at once, in a fresh tab" :against="['Dexie', 'SQLite on OPFS']">

Opening a project board starts six queries at once, in a tab that has not opened the database yet.

</BenchClaim>

<div class="home-features">
<div>

### Schema definitions

Typed, validated documents with Zod, Valibot or any Standard Schema library

```ts
import { z } from "zod";

const Todo = z.object({
  id: z.string(),
  title: z.string().min(1),
  done: z.boolean().default(false),
  createdAt: z.number(),
  tags: z.array(z.string()),
});
const User = z.object({
  id: z.string(),
  email: z.email(),
});
```

</div>
<div>

### Indexes

Sorted, multi-value, full-text and unique. New indexes are built from your existing data

```ts
const store = await openDocStore({
  name: "app",
  version: 1,
  collections: {
    todos: collection(Todo)
      .index("open", ["done", "createdAt"])
      .index("byTag", "tags[]")
      .text("search", "createdAt", "title"),
    users: collection(User)
      .unique("byEmail", "email"),
  },
});
```

</div>
<div>

### Live queries

Results update on every write, from any tab, and only the changed rows re-render

```ts
const stop = todos
  .where({ done: false })
  .orderBy("createdAt", "desc")
  .limit(50)
  .watch((docs) => render(docs));
```

</div>
</div>

[Read the docstore guide](../packages/docstore/README.md)

## Or build your own DB

kv is an ordered key-value store, shared by every tab. Build your own adapter, sync engine or database on it.

<BenchClaim measure="Random point reads" :against="['IndexedDB']" />

```sh
pnpm add @opfs-lsm/kv
```

```ts
import { openDb } from "@opfs-lsm/kv";

const db = await openDb({ name: "app" });
await db.batch((tx) => {
  tx.put(key, bytes);
});
for await (const { key, value } of db.range({ limit: 50 })) {
  // ...
}
```

[Read the kv guide](../packages/kv/README.md)

## Under the hood

<Illustration name="hood" full />

<div class="bench-title">

## Our benchmarks

<BenchCaveat />

</div>

We aim to make web apps faster, and so we optimize for loading multiple queries concurrently and warm navigations.

These benchmarks show our work in this direction.

<Benchmarks :charts="$frontmatter.bench" />

<div class="bench-foot">

Runs in headless Chrome 159 on an Apple M2 Pro.

[Every table](../docs/benchmarks.md) · [How we measure](../bench/README.md)

</div>
