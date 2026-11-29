# A second profile pass: warm index reads and the write path

Status: shipped. One change shipped: `decodeTuple` pushes onto an array its caller passes, so an
index entry that `queryEntries` hands out builds one array of values, and a docstore row key of
an ASCII id is copied unit by unit. Four other changes were measured and rejected.

Date: 2026-11-29. Chrome 158 headless and Node 26.13.1, macOS arm64, Apple M2 Pro, base commit
`add454c8`. The load average was 2 to 4. Node figures come from a replay of the `tracker/goals`
history at size `small` through docstore on the memory fs, and from a loop of the board's six
reads after it.

## Question

After [hot-path-profile-pass.md](hot-path-profile-pass.md), is there a change in kv or docstore that
makes a write or a warm read measurably faster for a few bytes?

## Where the time went

- The replay spends 13% of the tab in the memtable insert, as before: 9.5 probes a search, 7.8
  bytes compared a probe, a chunk of 732 rows and a table of 9,862 rows on average. A search takes
  about 290 ns in the replay and 75 ns in a microbench of the same size, so the cost is reading
  scattered row objects, not the compare loop.
- Deriving index entries takes 12% of the Node replay: both versions of a patched issue derive
  all nine of its indexes.
- A warm board spends 18% of its time building the entries `queryEntries` returns: per entry an
  array of values from `decodeTuple`, a second one from `concat` with the `eq` values, and the
  entry. Parsing the included fields' JSON is another 13%, in native code.
- Reads in a fresh tab and the `yjs/trace` reopen are three quarters idle, waiting on the browser.

## What was tried

| change | result | verdict |
|---|---|---|
| decode an entry's values into a copy of the `eq` values | the decode fell from 450 to 167 ms self of the Node board loop, the board from 575 to 510–545 µs | shipped, docstore +12 brotli bytes |
| sort a record's puts by key, then insert each from where the previous one landed | searches 21% less, the sort cost 174 ms more than they saved | rejected |
| skip a ready index whose fields equal in the stored and the next version | `indexEntries` 60 ms less, the compares and a second parse of the rows 100 ms more: nearly every tracker index holds `updatedAt` | rejected |
| copy memtable keys into 64 KiB slabs, so the bytes a search reads sit together | search 11% less | rejected: the row objects still scatter |
| `slice`, `set` or a loop for a short copy; `apply` or a latin1 TextDecoder in `asciiAt`; no `?? 0` in `compareBytes` | the current code is fastest or equal in each | rejected |

The Chrome A/B of the shipped change ran `pnpm bench tracker/goals --contenders docstore --reps 5`
on each build. `compare` marked 8 of 191 series, where chance alone marks about 6: warm
`assigneeLoad`, the goal with the most entries, 0.473 to 0.433 ms (1.09×), warm `board-serial`
1.03 to 0.985 ms, and `issueThread` first 1.78 to 1.50 ms faster; `import` batches 12.1 to 12.7 ms
and the longest frame of `statusCounts` slower, on paths the change does not touch. The
published tables were not rerun.

## Not measured

A per-chunk array of key bytes for the memtable search remains the one idea the profile points
at. It is a cache of key bytes, and the slab test bounds what contiguous bytes alone gain.
