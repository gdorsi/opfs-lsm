# Small docstore cleanups and one write across collections

Status: shipped. Of ten docstore changes from item 7 of issue 609, one shipped: `store.batch`
([docstore README](../../packages/docstore/README.md#writes)) writes to several collections in one kv
`update`, and took a tracker sync batch from 1.89 to 1.60 ms. Of the other nine, one did not
separate, four were dropped on an arithmetic bound, and four were judged from the code.

Date: 2026-12-10. Chrome 158 headless, macOS arm64, Apple M2 Pro, base commit `012db9fb`, load
average 1.2 to 7.8 with seven other agents queued on one bench lock. Series are `tracker/goals` and
`tanstack/todos` at size `small`, one run per lock hold, base and change alternated except in the 6 v 1 row.

## Shipped: one update for a batch across collections

A tracker sync batch wrote issues and comments as one `putMany` or `modifyMany` each. A handle runs
its kv updates one at a time, so each write waited for its own IndexedDB commit. With `store.batch`
the tracker contender commits the batch once.

| series, `tracker/goals` small, 4 v 4 | base | `store.batch` |
|---|---|---|
| replay `sync`, mean per batch | 1.89 ms (1.87–1.91) | 1.60 ms (1.59–1.60), 1.19× |
| replay, changes a second | 33.7k (33.3k–33.9k) | 38.1k (37.5k–38.5k), 1.13× |
| `recent` `edit` | 0.234 ms (0.226–0.239) | 0.197 ms (0.187–0.215), 1.18× |
| compaction bytes at settle | 189 MB (187–196) | 164 MB (157–164), 1.16× |

`import` batches hold one entity, so they did not move. No goal read separated. Fewer, larger records
left less to compact, which the `edit` line likely reflects too (inferred, not traced).

Reproduce: `node bench/cli.ts run tracker/goals --size small --reps 1 --contenders docstore` on each
side, alternated, then `compare`.

## Measured and dropped

| change | series it owns | base | change | runs |
|---|---|---|---|---|
| `putMany` into a collection with no index skips the `JSON.parse` of its documents, parsing a row only if a write reads it | `tanstack/todos` `insertMany` | 6.67 ms (6.61–6.71) | 6.65 ms (6.51–6.88) | 5 v 5, no series separated |
| the same, in Node | encode of 1,000 todos | 0.42 ms | 0.40 ms | 2 v 2 loops |
| bundle of the four below | `tracker/goals` `sync`, cold and warm goals | sync 1.90 ms (1.87–1.97) | 1.87 ms | 6 v 1, which cannot separate at 5%; inside the base range on every series |

The parse was not the cost: `JSON.parse` of one joined chunk takes about 5% of encoding a batch, and
`JSON.stringify` and the UTF-8 encode take the rest.

One change run never separates, so the drop rests on arithmetic: each change is under the 3% spread of its series.

- The open read the catalog in a `view`, so the first read at the open's seq skipped one catalog get.
  That get hits the block the open just read: tens of µs of a cold read of 2.5 to 7 ms.
- A stored row's text-index value was made only if a diff compared it. `textValue` of a title took
  0.84 to 1.16 µs in Node, about 25 per sync batch, 1.3% of a 1.9 ms batch.
- `getMany([])` returned without a `view`. The backlog page asks for no assignee, one view of a few µs.
- A write skipped the `shown` await when no change feed listens: two microtasks a write.

## Judged from the code

- Skipping the `where` clauses an index consumed, in a filtered run, and an `a === b` shortcut in
  `compareValues`: no benchmark runs the query builder, and the tracker goals call `collection.query`.
- A single-document `query` without `JsonBatch`: it saves one copy of one row into the batch buffer.
- A backfill derives every other index's entries per row to check that one batch can delete the row.
  No cheap bound replaces it: one multi-entry index may hold 1,000 entries of up to 8 KiB keys, over
  the 8 MiB batch limit, so the bound must count the real entries. No benchmark runs a backfill.
