# Implicit invariants: which hold, which break

Status: shipped. Two passes gave a check to every fact the packages relied on without a model or a test: 110 in the first, about 50 in the second. They found 20 counterexamples. 17 were fixed, one of them on main, and their scripts now run as checks. Three kv preconditions that no public call can break stay as counterexamples, each stated in a comment at the code that relies on it. A review of the fixes found five more counterexamples: four in the fixes themselves, and a write path the undeletable-document fix missed. All five are fixed, each with a check. How to run the checks is in [verification.md](../verification.md#check-the-implicit-invariants).

Date: first pass 2026-11-29 at `add454c8`, on a Mac, Node 22, z3 4.16 through python3, fast-check 4.10. Second pass and fixes 2026-11-30 from `a782bc26`, on a Mac (M2 Pro), Node 26, z3 5.4.1, then rebased on `5d8a772c` (large values, manifest v7, docstore `where` and one-call open) and on `311abc77` (one reserve shared by every host, dedicated Worker hosts, no TanStack Query adapter, so its checks went with it), where every check ran again.

Issues: #505, #506, #507, #508, #509 and #510 were fixed by the second pass, and #504 on main by `77950b17`. Main's `7f923645` fixed the `coalesced()` re-entry of #510. #511, running the checks in CI, is still open.

## What counts as implicit

An invariant is implicit when the code depends on it for correctness and nothing writes it down or checks it. That covers a byte order that has to match a value order, a sorted array that a later step binary-searches, an `as` cast, an unchecked index, two implementations of one rule, and a bookkeeping set that must match a store. The nine models in `verify-kv` were left out, and so was every fact a test asserts directly. The second pass read the code that changed since `add454c8`, and the two gaps the first pass listed: tanstack-db's on-demand bookkeeping and `boot` waiting for the open's load.

Each verdict comes from a script that runs the real code:

- `PROVED`: z3 proves a model of the code over every input, and a differential run checks that the real function agrees with the model on many inputs. The proof is about the model. The agreement with the code is sampled.
- `VERIFIED`: every input inside a stated bound.
- `HOLDS`: a seeded property test. This is evidence, not proof.
- `COUNTEREXAMPLE`: a `cex-*.ts` script that exits 1 and prints `COUNTEREXAMPLE` while the bug exists.

## Counterexamples a public call reached, now fixed

| Package | What broke | Fix |
|---|---|---|
| docstore (#504) | Under `index("ix", ["a", "b"])`, `put({ id, a: {} })` threw `document`, while `by: ["b", "a"]` stored it. A multi index did the same with `tags: [{}]` and no `b`, or with `tags: []`. A backfill over such a document failed the index. | Fixed on main by `77950b17`: a sorted index that is not unique reads a missing field as null, and an index decides whether it holds a document before it checks the values. `missing-path-order.ts` and `missing-multi.ts` check that rule. |
| docstore | A document admitted by three backfills, each fitting one batch, could not be deleted: its delete across every index passed kv's 8 MiB. Only `clear` removed it. A modify that grew a document over 1 MiB from 500 to 1,000 long tags did the same, since a write diffs its entries. | A write or a backfill stores a document only when its delete across every maintained index fits one batch. Otherwise the write throws `document`, and the index fails with `value`. |
| automerge (#505) | Tab B's load read the snapshots, then tab A's compaction removed them and the incrementals, then B read no incrementals. B missed a change stored before its load began. | The snapshot read also reads the incrementals in the same kv view, and hands them to the incremental read automerge-repo makes next. A save or remove of that document drops the handoff, and the one a snapshot read in flight would make, whose view predates the write. |
| yjs (#506) | Two persistences that drew the same random 32-bit session wrote to the same keys, and the later write replaced the earlier one. The seq also wrapped after 2^32 writes. | A persistence claims a session from a counter at key `y` with `update` before its first write. Keys are `<doc prefix><session u64><seq u32>`, and a wrapped seq claims a new session. Keys of the old layout are 4 bytes shorter, so they still load and the next merge replaces them. A name of 8,178 to 8,181 UTF-8 bytes, whose old keys fit 8 KiB and whose new ones would not, still loads and refuses writes. |
| kv (#507) | After a repair, `changes()` gave `append 1, gap 1, append 2`. | A repair pushes a gap only when the memtable jumped. |
| kv (#508) | From 8497060 to 8497061 bytes of `compactionMemoryBytes`, `maxSources` fell from 19 to 18. | `hostBudget` rounds the budget down to a multiple of 128 bytes. z3 proves no figure falls as the budget grows. |
| kv | A handler that unsubscribed itself let go of the full lock mid-answer, so its handle posted no `full-done` and the host never wrote the reserve again. An answer also called a handler removed meanwhile, and a closed handle kept answering while the next holder answered the same offer. | An answer calls the handlers it began with that are still subscribed, so one that subscribes again waits for the next offer. It stops when its handle closes, and posts `full-done` when it ends or when the handle closes mid-answer. |
| kv | `tupleBounds` of an all-FF 8 KiB key ended at 8193 bytes, so `count` and `deleteRange` refused the bounds of a stored key. | A range bound may be one byte longer than a key, and `tupleBounds(p)` is always `[p, p ++ FF)`. |
| tanstack-db | A load in flight buffered a change, a gap's reread took over every demand, then the load replayed its stale buffer. A deleted row stayed on screen. | A gap empties the buffer of every load in flight. |
| tanstack-db | `transact` resolved before the collection showed the write when the write landed while docstore reread its catalog, because the feed holds events until it has the catalog. | A docstore write resolves once every change feed of its collection has shown it, as an event or behind a gap. It waits only for the feed reads that hold records up to its own: of the catalog, or of the documents over 1 MiB that an event does not carry. |

## Counterexamples no public call reaches

| Package | What breaks | Verdict |
|---|---|---|
| kv formats (#510) | `decodeGeneration` read a u64 past 2^53 - 1 as the nearest double. | Fixed, then reverted to trust: the field is under the head CRC, which only the encoder writes, and the encoder stores no seq past 2^53 - 1. |
| kv store (#510) | The `replaceRuns` sort returned 0 for a leveled run with no key range. | Fixed: the sort compares ranges directly. No writer builds a leveled run with no range, and the manifest decoder trusts the run list under its CRC. |
| kv engine (#509) | The TS merge oracle dropped a seq-0 entry outside every mark that the wasm engine keeps. | Fixed: the oracle uses the engine's rule, `through > 0`. |
| kv store (#510) | `pageKey(run, page)` collides from run id 2^29. | Stays. It takes 2^29 `SstReader`s in one JS context. |
| kv store (#510) | `planCompaction` with `maxSources` 1 plans every L0 run. | Stays. z3 proves `hostBudget` gives at least 18. |
| kv store (#510) | The merge pump throws on a zero-length read demand. | Stays. The engine never demands 0 bytes. |
| kv coordination (#510) | A `coalesced()` pass that calls its own runner before its first await runs alongside itself. | Fixed on main by `7f923645`: the runner names a pass before it runs. `coalesced-reentry.ts` checks it. |

The three that stay cost bundle bytes to guard, and kv's import row sits at its budget. Each has a comment at the code that relies on it, and its `cex-*.ts` still exits 1.

## What holds

| Slice | Proved with z3 | The rest |
|---|---|---|
| kv engine | Key compare and common prefix. The varint round trip. Separators land `findBlock` on the right block. Bloom has no false negative. CRC slicing-by-8. The allocator's arithmetic. | The merge session's order, demands and run cut over 23,692 merges. Allocator sequences up to 5 ops. Seq-0 entries. |
| kv formats | Number key order and decode over all 2^64 patterns. CRC-32. Mark coverage and retirement. | String keys over all 1,112,064 scalar values. Tuple order, bounds at the key limit and decode refusals. SST layout. The manifest round trip, its u64 refusals, and the two manifest name parsers agreeing. |
| kv store | The seq u32 halves. Every `hostBudget` figure in range, fitting the memory promise, and monotone in the budget. `pageKey` injective below 2^29. | `planCompaction` over 2.2 million states. `RunLevel.get` and `cursor` ask only the runs that hold the key, over 819,604 scans. The memtable, scan merge, page cache and backpressure. |
| kv coordination | none | `serial` and `coalesced`, also a pass that calls its runner at once. Port replies. Row posting. `changes()` delivery, also after a repair. The lock graph: open, compact, reclaim, ingest, run, with pins as leaves. The reserve driver of two hosts that share the saved state, over 12,653,237 states. The full lock over 28,708 sequences, also a handler that subscribes again mid-answer. Range iterators, run files, file names and `boot` waiting for its load. |
| docstore | UTF-8 sizing. `touches` and `past`. | Every sequence of 4 commands over 2 ids. Queries against the documented filter and sort. Bounds at the key limit. Stored entries and diffs. The backfill's batch rule at exactly 8 MiB, for its entries and its delete, and a write's rule for its delete. Missing fields in every `by` order. A write resolves once its feeds show it, while another tab streams documents over 1 MiB. |
| tanstack-db and adapters | `compareStrings` equals UTF-8 byte order. `x - y` orders finite doubles. | A planned read equals TanStack's evaluator. The on-demand and eager runs against a model of what TanStack holds, with dropped appends, over 300 trials. Automerge keys stay below the other packages' keys. Yjs document prefixes form a prefix code. Sessions and seqs never repeat. |

## Limits of these checks

- A bound is a bound. The exhaustive domains are small, from 2 to 3 keys or 4 docstore commands. The claim that each generalizes is argued, not checked.
- Some proofs rest on an argument outside z3: the string order lifts from code points by a hand-written induction, and the CRC proof checks only the basis vectors.
- Some checks model the code instead of running it: the levels check's merge, the reserve driver's `moveReserve` loop, the `pendingBytes` model and the seq codec. Each is tied to the source by a differential run or a regex guard.
- The engine checks run a build of the engine source with internal functions exported, not the shipped `engine.wasm`.
- The two-tab checks run on fake-indexeddb and Node's Web Locks. Nothing ran in a browser except the `tracker/`, `yjs/` and `automerge/` bench drives.
- The automerge fix rests on automerge-repo reading the incrementals right after the snapshots, as `loadDocData` does in 2.6.0-alpha.5. Two Repos sharing one adapter that load one document at the same moment can take each other's handoff. Upstream can remove the handoff by reading `[documentId]` once and splitting the chunks.
- CI runs none of these checks (#511).
