# Live list upkeep: watch re-reads and the change feed

Status: rejected. No library code changed. Four changes from issue #609 item 4 were measured and none
separated from noise: reusing a watched list's documents that no change touched, a loop instead of
`flatMap` for `putLarge` rows, filtering a feed's index entries by the collection prefix, and a
sorted-index shortcut in `Change.before`.

Date: 2026-12-10. Chrome 158 headless and Node 26.13.1, macOS arm64, Apple M2 Pro, base commit
`012db9fb`. Load average 1.4 to 3.3, with other benchmarks queued on the machine.

## Question

In the published table, an on-demand docstore sync batch of `tanstack-live/screens` cost 3.51 ms
with four screens open, against 0.759 ms with none. Does docstore's live machinery pay that upkeep,
and do the four changes cut it?

## Where the upkeep went

`tanstack-live/screens` never ran `watch`, `watchCount` or `Change.before`: the TanStack adapter
read `changes()` only, for every collection, with or without a screen open. The profile came from
`node bench/probes/cpu-profile.ts tanstack-live/screens sync-live --contender tanstack-live/kv-ondemand`.

| `sync-live`, `kv-ondemand`, `small` (CPU profile) | tab self time |
|---|---|
| TanStack DB live queries (`live-query-collection`) | 1,154 ms |
| kv | 335 ms |
| docstore, reads and writes | 187 ms |
| docstore change feed (`append`, `apply`, `Change`, the `flatMap`) | about 10 ms |
| tab busy, the phase in all | 2,105 ms |

The IndexedDB contender, which has no docstore, paid a like upkeep: 2.79 to 5.00 ms a batch in the
published table. The screens' cost was TanStack's, and the feed was about 0.5% of the phase.

## The changes, measured in Node

An in-process probe ran each scenario on fresh memory-fs databases, base and change interleaved, 9
rounds a side of 300 cycles each. Median µs per cycle, range, and the share of pairs where the
change was faster (0.5 is a tie, 0.79 the 5% level at 9 against 9):

| scenario | base | change | faster |
|---|---|---|---|
| four feeds, batches of 5 issue puts: loop and prefix filter | 129.3 (122 to 188) | 129.8 (119 to 166) | 0.54 |
| exact `watchCount` on a sorted index: plus the `before` shortcut | 69.1 (57 to 103) | 60.4 (56 to 77) | 0.77 |
| the same without the shortcut | 69.1 | 61.2 (52 to 69) | 0.78 |
| `watch` of 50 rows, one row patched: reuse with no check (upper bound) | 1,468 (1,416 to 1,512) | 1,438 (1,391 to 1,525) | 0.68 |
| the same, reuse only when the feed showed the snapshot's records | 1,468 | 1,500 (1,396 to 1,696) | 0.41 |

The `watchCount` rows moved alike with and without the shortcut, so the shortcut did nothing. A
patch-to-callback cycle of a watch is the write, the read and the parse of 50 documents. Comparing
49 unchanged documents with `sameJson` was about 2% of it.

## What a reuse must keep

A document no change named since the last read is unchanged only when the feed has shown every
record of the new snapshot. kv can announce a record after a view already holds it, and a `gap`
hides the records it skipped. The safe version kept the feed's shown seq and fell back to `sameJson`
otherwise. `tests/live.test.ts` ("the documents a watch hands out again") pins both cases and a
write to another collection under the same id.

## Not measured

No `tanstack-live/screens` A/B ran in Chrome: the profile put the feed's share below run-to-run
noise. The probe's source is in the evidence comment of PR #611.
