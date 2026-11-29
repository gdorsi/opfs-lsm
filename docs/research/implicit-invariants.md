# Implicit invariants: which hold, which break

Status: open. 110 invariants that the packages relied on, but that `design.md` did not state and no check covered, got a check. 12 counterexamples reproduce against the real code, five of them through the public API. Every other check holds within its bound. Nothing is fixed yet. How to run the checks is in [verification.md](../verification.md#check-the-implicit-invariants).

Date: 2026-11-29, at `add454c8`, on a Mac, Node 22, z3 4.16 through python3, fast-check 4.10. The existing `formal:kv` suite passed on the same commit.

Rerun 2026-11-29 on Linux x64, Node 24, z3 5.4.1, with `main` at `dac44fe3` merged in: every check passes in 15 minutes and the 12 counterexamples reproduce.

Issues: docstore field order #504, automerge load race #505, yjs session collision #506, kv repair gap #507, kv budget #508, merge oracle at seq 0 #509, the six internal counterexamples #510, running the checks in CI #511.

## What counts as implicit

An invariant is implicit when the code depends on it for correctness and nothing writes it down or checks it. That covers a byte order that has to match a value order, a sorted array that a later step binary-searches, an `as` cast, an unchecked index, or two implementations of one rule. The nine models in `verify-kv` were left out, and so was every fact a test asserts directly.

Each verdict comes from a script that runs the real code:

- `PROVED`: z3 proves a model of the code over every input, and a differential run checks that the real function agrees with the model on many inputs (exhaustive where the domain allows, else 10k or more samples). The proof is about the model. The agreement with the code is sampled.
- `VERIFIED`: every input inside a stated bound.
- `HOLDS`: a seeded property test. This is evidence, not proof.
- `COUNTEREXAMPLE`: a `cex-*.ts` script that exits 1 and prints `COUNTEREXAMPLE` while the bug exists.

## Counterexamples reachable through the public API

| Package | What breaks | Harm | Script |
|---|---|---|---|
| docstore | A document whose `by` fields hold a non-scalar and a missing field is refused or stored depending on the field order. Under `index("ix", ["a", "b"])`, `put({ id, a: {} })` throws `document`. With `by: ["b", "a"]` the same put is stored, as the README's rule for a missing field says. A `text` index whose field is missing behaves the same. A v2 index added over such a stored document is marked failed, and every query on it throws `index-failed` instead of returning `[]`. | A valid document is refused, or a new index never builds, because of the field order in `by`. | `packages/docstore/formal/implicit/cex-missing-path-order.ts` |
| automerge | Tab B calls `repo.find(url)`. Between B's read of the snapshots and its read of the incrementals, tab A's save compacts the document and removes both. B's document lacks a change that was stored before B's load began. The disk is intact: a later load has the change. | B shows a stale document and keeps editing it until it reloads. The cause is upstream: automerge-repo loads with two range reads, and the adapter cannot join them in one view. | `packages/automerge/formal/implicit/cex-load-race.ts` |
| yjs | `KvPersistence` keys an update by a random 32-bit session and a seq that starts at 0 per instance. Two instances of one document that draw the same session write their first updates to the same key, and the later write replaces the earlier one. | Silent loss of a stored update, and every later update that depends on it stays pending. The odds are about n²/2³³ for n stored sessions (computed, not measured): about 3e-5 per document per merge cycle at the default `trimSize`. | `packages/yjs/formal/implicit/cex-session-collision.ts` |
| kv | Tab A opens, tab B writes and flushes, generation 1's manifest and run are deleted from disk by hand, and A calls `sync()`. The script opens A with no BroadcastChannel, to stand in for the moment before A handles B's messages. That the same moment exists with the channel is argued, not shown. A's `changes()` feed gives `append 1, gap 1, append 2`. The contract asks for one event per seq, in increasing order. The repair path pushes a gap whenever it repaired, even when the memtable did not jump. | Low. The data is right. Docstore and tanstack-db treat a gap as "read again" and do one needless reload. A listener that asserts increasing seqs fails. | `packages/kv/formal/implicit/coordination/cex-repair-gap.ts` |
| kv | One more byte of `compactionMemoryBytes` can lower a figure. From 8497060 to 8497061 bytes `maxSources` falls from 19 to 18 and `l0StopRuns` from 18 to 17. The script scans every whole-byte budget from 8 to 70 MiB, about 8 s, and finds 76 figure drops at 40 budgets, while `tests/budget.test.ts` claims none, sampling whole MiB only. | Negligible. Rounding the budget down to a multiple of 128 bytes first removed every drop in a scan that was not kept. The other fix is to weaken the test's claim. | `packages/kv/formal/implicit/store/cex-budget-monotone.ts` |

## Counterexamples no public call reaches

| Package | What breaks | Why no call reaches it |
|---|---|---|
| kv formats | `decodeGeneration` reads a u64 past 2^53 - 1 as the nearest double, with no error. `decodeMarks` and `decodeOps` refuse the same value as corrupt. | The encoder writes only safe integers. Only a foreign writer, or a corruption that keeps the CRC valid, produces one. |
| kv store | `pageKey(run, page)` collides from run id 2^29, so block 1 reads block 0's bytes. | It takes 2^29 `SstReader`s opened in one JS context. |
| kv store | `planCompaction` with `maxSources` 1 plans every L0 run, because `l0.slice(-(maxSources - 1))` is `slice(-0)`. | z3 proves `hostBudget` gives `maxSources` of at least 18. |
| kv store | The merge pump throws a `TypeError` on a zero-length read demand. | The engine never demands 0 bytes. |
| kv store | The `replaceRuns` sort returns 0 for a run with no key range, which is not a total order, so a get in that level misses keys. | No path writes a leveled run with no range. The manifest decoder does accept one. |
| kv coordination | A `coalesced()` pass that calls its own runner before its first await runs alongside itself. | Every pass awaits before any path back to its runner. |
| kv engine | For an entry at seq 0 outside every mark, the wasm merge keeps it and the oracle in `tests/oracle/merge-ts.ts` drops it. | No write takes seq 0. The engine is right: a mark that holds no key drops nothing. The oracle needs `throughAt > 0`. |

## What holds

| Slice | Checks | Proved with z3 | The rest |
|---|---|---|---|
| kv engine (`packages/kv/engine`) | 10 | Key compare and common prefix match `bytes.ts`. The varint round trip through all four TS decoders. Separators land `findBlock` on the right block. Bloom has no false negative. CRC slicing-by-8 equals bytewise CRC-32. The allocator's arithmetic. | The merge session's output order, demand stream and run cut over 23,692 merges. Allocator op sequences up to 5 ops and at the 4 GiB edge. The fold of the flush encoder. |
| kv formats | 33 | Number key order and decode, over all 2^64 patterns. CRC-32 against its definition. Mark coverage and retirement. | String keys over all 1,112,064 scalar values. Tuple order, bounds and decode refusals, exhaustive over small domains. SST layout, separators, Bloom bytes and cursors, 300 property runs. The manifest round trip, 20k property runs. |
| kv store | 30 | The seq u32 halves. Every `hostBudget` figure stays in range and fits the memory promise. `pageKey` is injective below 2^29. | `planCompaction` keeps levels sorted and disjoint, reads equal the log fold, and compaction settles, over 2.2 million states. The memtable chunks and the scan merge match a sorted model exhaustively. The page cache and backpressure, property tests only. |
| kv coordination | 13 | none | `serial` and `coalesced` order. Every port request gets one reply. Coalesced reads return the bytes of separate reads. Row posting, over 2 million sequences. `changes()` when a listener throws or closes the handle. The lock graph has no cycle. |
| docstore | 12 | UTF-8 buffer sizing over every UTF-16 unit. `touches` and `past`, within bounded key lengths. | After every sequence of 4 commands over 2 ids, kv holds exactly the catalog, the rows and the entries those documents derive (194,481 sequences, 240 s, run once with `model-sequences.ts 4`; `run.sh` runs length 3, 9,261 sequences). Queries, counts and pages match the documented filter and sort (2.8 million reads). Catalog ids are never reused. Two tabs, 500 property runs. |
| tanstack-db and adapters | 12 | `compareStrings` equals UTF-8 byte order. The surrogate shortcut is safe. `x - y` orders finite doubles exactly. | A planned read equals TanStack's own evaluator over about 100k random loads. Query keys fit in 8 KiB. The automerge key codec. Two automerge tabs converge. The tanstack-query keys round trip. |

The lock check found an order that `src/locks.ts` does not state: open, compact, reclaim, ingest, run. The host asks for the reclaim lock while it holds ingest, and a tab can hold reclaim while it waits on ingest. That is no deadlock only because the host's request uses `ifAvailable` and never waits.

## Limits of these checks

- A bound is a bound. The exhaustive domains are small, from 2 to 3 keys, 5 allocator ops, or 4 docstore commands. Each worker chose its domain to reach every branch, and the claim that it generalizes is argued, not checked.
- Some proofs rest on an argument outside z3. The string order lifts from code points to whole strings by a hand-written induction. The CRC proof uses linearity over GF(2) and checks only the 96 basis vectors in z3. `crc32Combine` is checked for blocks up to 4096 bytes and 2,300 random lengths.
- Some checks model the code instead of running it: the levels check's merge, the `pendingBytes` model, and the seq codec. Each is tied to the source by a differential run or a regex guard.
- The engine checks EN1, EN2, EN5, EN6 and EN8 run a build of the engine source with internal functions exported, not the shipped `engine.wasm`.
- The two-tab checks run on fake-indexeddb, whose transaction order is not Chrome's. Nothing ran in a browser.
- CI runs none of these checks. Adding them needs python3 with `z3-solver` on the runner and about 8 minutes.
- This note groups the verdicts by slice. Each check prints the invariants it checked with their bound or run count, so the full list is the output of `pnpm formal:implicit`.
- Not checked: tanstack-db's on-demand bookkeeping (`synced`, `bound()`), which needs a model of TanStack's sync transactions, and `boot` waiting for the open's load.
