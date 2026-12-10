# Micro changes to the wasm engine's loops

Status: rejected. No code changed. The engine's `contains()`, `mergeSort`, `Writer` and Bloom
filter loops are as they were. A test now pins a digest of the bytes the engine writes and scans,
so a later change to these loops proves that it keeps the SST format.

Date: 2026-12-10. Node 26.13.1 and Chrome 158 headless, macOS arm64, Apple M2 Pro, base commit
`012db9fb`. Seven other sessions shared the machine through one bench lock: the load average was
1.3 to 3.9. Every variant wrote the same bytes and hits as the base engine, by the digest of
`packages/kv/tests/engine-bytes.test.ts`.

## Question

Issue 609, item 8 named five loops of the engine. Which of them make a goal faster?

## Verdict

Each variant changed one loop of the base engine. The engines ran in one Node process, in turn, 15
rounds of 50 ms each, with the script in [a comment on PR 612](https://github.com/gdorsi/opfs-lsm/pull/612#issuecomment-7601709495). The table gives the
median time per call against the base engine's, and the size of `engine.wasm` alone at brotli
level 11 against the base's 6,035 bytes.

| variant | encode, unsorted (9k random keys / 5k doc keys) | encode, sorted | scan of 68 blocks: miss / hits | `engine.wasm` brotli bytes | verdict |
|---|---|---|---|---|---|
| `contains()` tried only the starts a match fit, eight at a time | 1.01 / 1.00 | 1.00 / 0.99 | 0.59 / 0.86 to 0.96 | +89 | rejected |
| `mergeSort` merged back and forth between two buffers | 1.00 / 1.00 | 1.00 / 0.99 | 1.00 | +17 | rejected |
| `Writer.cut()` reserved a block once and stored in place | 0.98 / 0.98 | 0.95 / 0.95 | 1.00 | +62 | rejected |
| exact Barrett reduction in `appendBloom` | 1.11 / 1.04 | 1.19 / 1.05 | 1.00 | +49 | rejected |

- The sort compared keys that sat apart in the input: 9,000 random keys took 1.2 ms of a 2.2 ms
  encode, and the copy per merge level that two buffers saved was a small part of it.
- `Writer.cut()` saved 5% of a sorted encode. `tracker/goals` replay gave 33.7k ops/s on the base
  and 33.6k with the change, 3 runs against 2, which a rank-sum test cannot separate at 5%. No more
  runs were spent on it: the encode was a small part of a flush.
- V8 on the M2 Pro divided faster than the Barrett multiply and correction that replaced it.
- Capping `commonPrefix` in `Writer.push` at the previous record's shared length was not built.
  `commonPrefix` stopped at the first byte that differed, which for sorted keys was never past that
  length, so the cap could save at most one 8-byte step.

The `contains()` scan was the only variant faster in a loop that a goal waits on. On
`tracker/goals` at `small` with docstore, 4 runs a side alternated with the base, the `search`
goal did not move. The branch side pooled two builds: its runs 1 and 2 also carried the
`Writer.cut()` change, and its runs 3 and 4 carried `contains()` alone. `Writer.cut()` did not run
on a read.

| `search` | base | `contains()` change |
|---|---|---|
| cold | 4.28 ms (4.23 to 4.43) | 4.24 ms (4.08 to 4.48) |
| first | 0.757 ms (0.745 to 0.827) | 0.761 ms (0.719 to 0.798) |
| warm | 0.291 ms (0.258 to 0.311) | 0.288 ms (0.259 to 0.315) |

A search read index entries until it had 20 hits. The scan's share of the goal was too small for
0.59 to 0.96 of it to show (inferred: the goal was not profiled).

Not measured: a phone, whose division and memory are slower than the M2 Pro's.

Reproduce the goal runs with `node bench/cli.ts run tracker/goals --contenders docstore --size small --reps 1` in each checkout, then `compare`.
