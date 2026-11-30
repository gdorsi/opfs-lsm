# Engine WASM ABI

The contract between `packages/kv/src/store/engine.ts` and any engine
`.wasm`. The AssemblyScript sources next to this file implement it, and
`build.sh` builds them into `packages/kv/wasm/engine.wasm`. The loader does
not know which implementation it has, so another language can provide a
module without touching the loader. A module is conformant when the kv
unit and fuzz suites pass with it copied to `packages/kv/wasm/engine.wasm`.

## Shape

The module imports nothing and exports `memory` plus the functions below.
Integers are `u32` unless stated. Every function that does work returns an
`i32` status: `0` is success, a negative value is an error code from the
table at the end. On error the result is empty.

JS never allocates or frees. It asks for an input region, writes bytes into
it, calls one operation, reads the result, and is done. Both regions are
valid only until the next call into the module.

```text
input_ptr(len: u32) -> u32
    Address of an input region of at least `len` bytes. JS writes the
    packed arguments of the next operation there. Returns 0 when the module
    cannot allocate it. The region may move between calls.

result_ptr() -> u32
result_len() -> u32
    The bytes produced by the last successful operation. After a merge
    session's WRITE they point into the session's own output buffer.

encode_sst(ptr, len) -> i32
    Input: entry records (below) in the order they were written, in any
    key order. Result: one run record (below): the SST, which holds each
    key once as its last record, and what the encoder knows about it.
    Returns -6 for a large put whose value is not 4 bytes.

scan_block_contains(ptr, len, pat_ptr, pat_len) -> i32
    Input: one data block, the bytes the run's index names, and a
    pattern list. Both live in the input region; `pat_ptr` may point
    anywhere inside it. Result: hit records in key order. A large put is
    a hit whatever the patterns: its bytes are not in the block.
```

### Merge session

A compaction step runs as a session the host pumps, so the module holds a
window of each input instead of the whole input. A module holds at most
one session.

```text
merge_open(ptr, len, drop_tombstones: i32, target_bytes: f64,
           chunk_bytes, tail_bytes, yield_bytes) -> i32
    Input: source list (below), newest source first, then the base
    manifest's marks block, which the session copies without checking it:
    the host encoded it, and a malformed block traps when a pump reads the
    malformed part. Checks every run's index and keeps its block lengths.
    Reserves the working set: about `chunk_bytes` per source, four bytes
    per input block, and the output buffer. The input region also holds
    every input run's whole index as the host passed it. Returns 0,
    -12 while a session is open, -5 for a malformed list, -1 for a run
    shorter than a footer, -4 for an index whose CRC does not match, -5
    for an index that is malformed or whose blocks would end past the
    run's footer, or -10 when the working set cannot be reserved.
    It traps only when memory cannot hold the session's own objects, a few
    hundred bytes per source.

merge_pump() -> i32
    Merge until the host has to act, always between two keys. Returns
      1 NEED     result: demand records. Read each, `merge_feed` it, pump.
      2 WRITE    result: the next bytes of the open output run, in the
                 session's buffer. Copy them out before the next call.
      3 RUN_END  result: run head (below) · first_key · last_key · refs
                 · index. Every byte of the run was in a WRITE.
      4 YIELD    about `yield_bytes` of input were merged; result empty.
      5 DONE     result empty. Every run's CRC matched.
    or a negative error code. -15 (UNFED) means a demand was not fed yet
    and leaves the session as it was; any other error is final, every later
    pump returns it, and no output of the session may be installed.

merge_feed(source, len) -> u32
    Address where the `len` bytes of `source`'s demand go. JS writes
    exactly `len` bytes there before the next call. 0 when `source` has no
    unfed demand of that length.

merge_close() -> i32
    Drop the session and its buffers. Returns 0, with or without one open.
```

A session asks for whole blocks only, and knows where they are from the
index the source list gives for the run: the run holds none. For each run it
first reads the last `min(size, tail_bytes)` bytes, which hold the footer
and usually the bloom, then the rest of the bloom if the tail missed it,
then its data blocks in order, up to `chunk_bytes` per read. When the tail
holds the whole run, that one read is all. A NEED lists every source that
cannot go on, plus a read-ahead for each source holding less than half a
chunk. A run whose block lengths do not add up to the data length in its
footer fails with -5 once its footer is read.

A source is runs read back to back as one key-ordered stream. Across
sources the newest wins; within a source the last duplicate of a key wins,
across block and run boundaries. A source whose keys go back fails with -13.
Output runs are cut at key boundaries once their entries, sized as entry
records (below), reach `target_bytes`.
A winner whose seq is at or below the highest `through` among the marks
that hold its key is dropped, delete or put. A winner keeps its tag, so a
large put stays one, and an output run's references are those of the large
puts it holds.

## Wire formats

All integers little-endian.

```text
entry record     u8 tag (1 put, 2 del, 3 large put) · u64 seq · u32 key_len
                 · key · for a put only: u32 value_len · value. A large
                 put's value is the u32 `at` of its reference
pattern list     repeated: u32 len · bytes
hit record       u32 key_len · u32 value_len · u64 seq · key · value. Bit 31
                 of value_len is set for a large put, whose value is its
                 u32 `at`
run record       run head · sst (size bytes) · first_key · last_key · refs
                 · index
source list      u32 count · repeated: u32 run_count · run_count × (u32 size
                 · u32 index_len · index)
demand record    u32 source · u32 run · u32 offset · u32 len
run head         u32 entries · u32 size · u32 first_key_len · u32 last_key_len
                 · u32 ref_count
refs             ref_count × (u64 seq · u32 at): the large puts of the run,
                 in key order
index            u32 blocks · blocks × (varint separator_len · varint
                 block_len) · the separators, back to back · u32 crc32 of
                 every byte of the index before it. It is the run's block
                 index as the manifest stores it (docs/manifest-format.md).
                 In a result it runs to the end of the result
marks block      u32 count · per mark: u32 start_len · start · u8 has_end
                 · (u32 end_len · end, when has_end is 1) · u64 through
                 · u64 at. The end is exclusive, no end is the end of the
                 key space. The module ignores `at` and `count`: it reads
                 marks to the end of the block, so an empty block is no marks
```

A run record and a RUN_END carry what the manifest records about a run, so
the caller never reads the SST back for it. A large put's value is stored
apart, under the seq of its record and its `at` (docs/design.md, "Large
values"), and the run's references name each one it holds. `entries` is 0 for an empty run,
whose two keys are empty; it is what tells an empty run from one whose only
key is the empty key. The keys and the index follow the SST because the
encoder only knows them when the run is complete. The SST holds no index, so
a merge is opened with the one its encoder reported.

`target_bytes` is an `f64` so JS can pass `Number.MAX_SAFE_INTEGER` for
"one output run"; implementations saturate it to their address size.

## Error codes

```text
-1  TOO_SHORT          -5  TRUNCATED           -9  BAD_BLOCK           -13  OUT_OF_ORDER
-2  BAD_MAGIC          -6  BAD_TAG            -10  OUT_OF_MEMORY       -14  NO_SESSION
-3  BAD_VERSION        -7  TRAILING_GARBAGE   -11  PATTERNS_TRUNCATED  -15  UNFED
-4  CRC_MISMATCH       -8  COUNT_MISMATCH     -12  SESSION_OPEN
-99 other
```

The loader maps any negative status to `CorruptDatabaseError`, except
`-10`, which it reports as an out of memory error naming the operation
and the input size, and -12, -14 and -15, which are host bugs, not corrupt data.

## Memory

The module allocates dynamically and grows its memory by what an
allocation lacks. `input_ptr` grows a reused input buffer, and an
operation allocates what it needs through the module's allocator. Outside
a merge session it never returns -10; running out of memory inside an
operation traps, which the loader sees as a `WebAssembly.RuntimeError` and
answers by replacing the instance and throwing. A merge session reserves
its working set in `merge_open`, and its reader grows its buffers (for a
block, a run's bloom, or an entry larger than any before) without
trapping, so it returns -10 instead. Its writer grows
with the open output run, bounded by `target_bytes`: the staged block, the
output buffer, one bloom hash per key and one index entry per block, kept
until the next run ends. Running out of memory in the writer traps as it does outside
a session.
