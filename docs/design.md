# opfs-lsm design

`@opfs-lsm/kv` is an embedded key-value store for the browser. Keys and values are byte arrays.
It is a log-structured merge tree (LSM). Writes go to a write-ahead log (WAL) in IndexedDB.
Sorted, immutable SST files in the Origin Private File System (OPFS) hold the data once it has been flushed out of the log.

Every tab of an origin can open the same database. Each tab appends to the shared log, keeps its
own memtable of the writes that are not yet in an SST, and answers reads on its main thread. The
host turns the log into SST files and compacts them, in a SharedWorker, or in one dedicated Worker per handle where the page has no SharedWorker or OPFS no `createWritable()`.

The design ranks its goals in this order:
1. Read and write latency.
2. Consistency. Every read sees the state after one prefix of the log.
3. Persistence. An acked write should survive, but the engine gives it up before the first two.

This document covers the kv engine only. The packages built on it are not described here.

All multi-byte integers are stored in little-endian order.

## Storage layout

A database named `<name>` lives in two stores:

```tree
IndexedDB  "opfs-lsm-wal/<name>"
  ├── wal    seq -> bytes              one record: acked batches, packed
             [seq, at] -> bytes        one large value of that record
  └── meta   "ingestedThrough" -> seq  no record at or below it is read
             "generation"      -> n    the manifest tabs read
             "manifest"        -> bytes  the head of the manifest last flushed or compacted
             "topGeneration"   -> n    highest manifest number recovery has seen
             "destroyedTop"    -> n    manifests numbered up to this predate a destroy
             "reserve"         -> state  the reserve's state, shared by every host

IndexedDB  "opfs-lsm-destroyed"         one per origin
  └── destroyed  <name> -> { head, top }  a database destroyDb removed, until <name> opens again

OPFS  opfs-lsm/<name>/
  ├── m/<generation, 16 digits>.mft    manifests
  ├── l0/<firstSeq>-<lastSeq>.sst      flushed runs, may overlap
  ├── l1/c<n>.<i>.sst                  compacted runs, disjoint within a level
  ├── l2/...
  └── reserve                          bytes the host gives back when a write is refused
```

* A **seq** is the position of a batch in the log. Seqs start at 1 and have no gaps, except
  where a power loss lost them from both stores. A seq is never handed out twice.
* A **run** is one SST file. A run path is written once and never rewritten, so a tab caches a
  parsed run by its path with no invalidation.
* A **generation** is one numbered manifest that lists the live runs. A manifest number never
  names two different manifests.
* The **recorded generation** is the one in `meta.generation`. Tabs read it, and not the newest
  file in `m/`.

## Write-ahead log

### WAL records

A record of the `wal` store holds the ops of one or more acked `put`, `delete` or `batch` calls
([Append](#append) packs them). An `update` takes at most two records, alone in each. A batch with no ops
writes nothing and resolves with the `appliedThrough` of its tab. The key is the seq. The value is one
`ArrayBuffer`: an optional header, then the ops of its batches back to back, in call order:

```layout
| u8 4, u64 seq   the header: the seq the row is valid at     (optional)     |
| u8 type         0 = put, 1 = delete, 2 = large put, 3 = range delete       |
| u32 key length                                                             |
| key             the start key, for a range delete                          |
| u32 value length                                    (type 0 only)          |
| value                                               (type 0 only)          |
| u8 has end                                          (range deletes only)   |
| u32 end length, end                                 (if has end)           |
| u64 through     as the writer asked                 (range deletes only)   |
```

A writer that gives no `through` stores 2^53 − 1. The record's seq bounds it (see [Range deletes](#range-deletes)), so the
stored value never needs the seq the record will get. A large put stores its key alone ([Large values](#large-values)).

A row with a header has its ops at the seq the header names, and none at any other: its bytes and its key decide, the same
for every reader. A row that is not an `ArrayBuffer`, that ends inside an op, that holds a header after its first byte, or
that holds a range delete whose start is not below its end, fails with `CommitError`, whatever its header names.

### Append

`put`, `delete` and `batch` append by group commit. A tab has at most one group-commit transaction
open. The append that opens it and the appends issued synchronously after it join it, and appends
that arrive while it commits form the next group. A group is one `readwrite` transaction over `wal`:

1. Pack the batches into records in call order, since IndexedDB opens and reads at a cost per record. A batch joins
   the record before it while that stays under 63 KiB, below the 64 KiB past which Chrome stores a value as a blob file.
   A batch with a header or a large value has a record of its own, and one with a range delete starts a record, so it
   covers the batches before it.
2. `add` each record, in order, with no key: the store's key generator assigns its seq.
3. Commit in a microtask, without waiting for the results of the adds.

The records, and the large values beside them, are the only writes. A group commits or aborts as a whole, and a failed group
fails every write in it. A group the browser refuses for space is added once more (see [Reserve](#reserve)). IndexedDB serializes
`readwrite` transactions that share a store, so two tabs cannot take the same seq. An aborted transaction reverts the key generator, so committed seqs stay gapless.

Nothing stores the head, the seq of the last committed record. It is the last key in `wal`, or
`ingestedThrough` when no record is past it. Only recovery and `destroyDb` move the head past the last
key: they add and delete a record at the new head, which moves the key generator to `head + 1`. A
power loss that loses commits also loses what they did to the key generator, and this is what keeps
the next append from taking a seq that a manifest already holds.

`update(keys, body)` runs the synchronous `body` on what its tab reads and appends, by group commit, a row whose
header names `appliedThrough + 1`. The row takes that seq only if no write committed since the read. Failing that, the
update runs in one transaction that reads the tail, applies it to the memtable, runs `body` and adds the batch at
`head + 1`, which no writer can beat. So does an update whose `body` wrote nothing or threw, or one issued while
appends of its handle are in flight: its transaction is created after theirs, so `body` reads them. After a row loses,
the handle appends no such row until one of those transactions writes with an empty tail. `tx.read` reads more keys in
the turn `body` runs in, so in the same state. A run of `body` that needs a value not in memory appends nothing, and
runs again once the value is loaded. A handle runs its updates one at a time, in call order.

The commit point is the `complete` event of the transaction, at the default IndexedDB
durability. The writes of a group commit in seq order. A commit survives a tab crash. It may not
survive a power loss. The caller's promise resolves with the seq of its record, which the batches
packed with it share, after the record joins the memtable and is announced once. If its seq is not
the next one, another tab appended first, and the tab reads the tail before that. At the promise,
the writer sees its own write and every earlier one.

### Reading the tail

`openDb`, `sync` and a catch-up after an append read the same way. One transaction reads
`ingestedThrough`, then the head, then every record in `(after, head]`, where `after` is
`max(since, ingestedThrough)` and `since` is the `appliedThrough` of the caller. An open starts
at 0, so it replays the whole uningested WAL; the host flushes at `maxWalBytes`, so that replay
is normally near the limit, but the tab's read path truncates nothing.

Seqs are gapless above `ingestedThrough`, and no tab has applied a seq past the head, so the head
is past `after` only when `after + 1` is a key. One point read answers that, and the last key is
read only when it is there. In Chrome a range read past the last record steps over every row
deleted since IndexedDB last compacted. The position of a record in its range gives its seq. A
range that returns fewer records than it spans throws `CommitError` (`wal gap`).

### Truncation

An ingest sets `ingestedThrough` and `generation` and deletes every record at or below the
*previous* `ingestedThrough`, in one transaction. The WAL therefore holds the uningested seqs
plus the seqs the last ingest folded. Recovery needs the second group when a power loss keeps
this commit and loses the new run. No read touches them.

## Memtable

Each tab holds one memtable. It holds the WAL records in `(ingestedThrough, appliedThrough]`,
where `ingestedThrough` is that of the installed generation, folded to one row per key:

```
MemRow = { key, seq, kind: "put" | "del", value? }
```

Records apply in seq order with no gaps. A record that skips a seq is refused, and the tab reads
the WAL tail instead. So the memtable is one exact prefix of the log, and every read depends on it.

A group is the keys that share their first four bytes, which in docstore name one index. A write
appends its rows to the unsorted list of their group. A read first sorts the lists of the groups it
touches into chunks of rows in key order, up to 1024 a chunk, split at 512. Until the next install,
a write puts the rows of those groups in their place. Rows of a group that nothing read are dropped
unsorted. Past 256 groups, the table sorts every row as it comes.

The memtable also holds the marks of the range deletes in its records. Applying a range delete
removes the rows it covers at once, so a row the memtable holds is never covered.

Every `view` opened between two writes shares one pin. It reads the live table until the next
write, which gives it the chunk references, marked shared, and a copy of the unsorted lists. When it
sorts a list after that, the live table sorts its own too, for the next pin. A scan shares the
chunks in its bounds. The live table copies a shared chunk before it writes to it, and a range
delete replaces each chunk it changes and drops each it empties.

When the installed generation moves forward, the memtable drops the rows that the newly ingested
seqs wrote, and the marks of the newly ingested records.

### Backpressure

`bytes` sums key bytes, value bytes and 256 bytes over the rows held, an overwritten one until a
read sorts its key in. A limit of 16 MiB per tab bounds it, with two thresholds:

| State | Entered | Effect |
|---|---|---|
| below | Under 7/8 of the limit | None. |
| requested | At 7/8 | The tab asks the host for one flush and keeps writing. |
| waiting | At the limit | A write waits for that flush before it appends. A write called while one waits takes its turn after it, so `put`, `delete` and `batch` append in call order. An `update` reads when its turn comes, and a write called while it reads can append before it: `body` then reads that write. |

One flush is in flight per tab. If the flush fails, or returns without moving the generation,
the write goes on, and the tab asks again after the memtable grows by another 1/8 of the limit.
A host that never answers, as a worker that died after it loaded, holds writes at the limit. The thresholds are checked only on a write.

## SST file format

A run is one SST file: sorted data blocks, a bloom filter and a footer. Its byte layout is in
[sst-format.md](sst-format.md).

### Reading a run

A tab holds each run of its installed generation open, through the page's read worker ([Where code runs](#where-code-runs)), and
reads it on demand. The manifest holds each run's block index, so a read loads only the blocks it needs. A get with no bloom
filter cached starts reading the filter and does not wait for it. The reads a tab issues in one turn cross to the read worker as
one message, and the blocks come back as one message with a buffer each. A scan past its first block reads ahead toward its
bound: when at most half a window is asked past the block it enters, it doubles the window, from 1 block to 32, and asks for
every block up to a window past it. A scan that jumps over more than 3 blocks starts again at 1. One cache per tab holds them, capped by `openDb({ cacheBytes })`, 256 MiB by default.

A read is synchronous while its bytes are cached. Otherwise the caller awaits the load and reads
again, keeping what it read outside the cap. A value over the cap is never cached. A point get:

1. Rejects the key if it falls outside the first and last keys of the run.
2. Rejects it if the bloom filter is cached and says no.
3. Binary-searches the block index for the one block that could hold the key.
4. Binary-searches the offset table of the block, then walks at most 4 records in place.

Tabs do not check a run's CRC. The host checks it when it reads a run as a compaction input.

## Manifest format

A manifest, `m/<generation>.mft`, lists the runs of one generation. Its byte layout is in
[manifest-format.md](manifest-format.md).

`through` is the seq the runs reach. The runs hold the fold of every seq up to it and no seq
past it. An ingest sets it to the last seq it folded. A compaction keeps the value of its base.

It also holds the marks of the [range deletes](#range-deletes) up to `through` that its runs may still hold versions for, and each run's `marksThrough`.

A new manifest takes a number one past the highest in use: the newest file in `m/`, the
recorded generation and `meta.topGeneration`. Numbers can skip.

## Reads

`get` reads the memtable, then the installed levels newest first, up to the first that holds the
key; each L0 run is a level, and a deeper one asks the run whose range holds the key. It goes on
past a run whose bloom filter is not cached, so a cold get reads its block of every level at once,
and waits at one whose filter says it may hold the key. It touches neither IndexedDB nor the host, except to load a [large value](#large-values). `getMany` reads many keys at once, and with `decode` copies no value.

`range` merges one cursor per source: the memtable, each L0 run, and each deeper level as a whole. For each key the newest
source wins, and tombstones are dropped. The waiting sources sit in a list sorted by key and then by age, which a source
enters from the front, so one that keeps winning costs one comparison per key, and two that tie on a key are compared once.
A level cursor opens only the runs the scan reaches, and finds each bound in a block with one search of its offset table.
`reverse` reads a block 4 records at a time from its end.

`count(range)` and `offset` pass entries they do not yield. When one source wins twice in a row, the merge searches it for the
smallest key waiting in the others and passes every entry before it. A block wholly before that key adds the `puts` of its index
entry unread, so damage in it goes unnoticed. A block the pass stops in is walked if it holds a tombstone. A search costs about 3
steps, so the merge keeps a budget: a step adds a 16th, a passed entry 1, and a search takes 4. Scans with `valueContains` or under a range-delete mark only step.

`range({ valueContains })` keeps the live puts whose current value holds every pattern. Each
source filters on its own, one block at a time, and only the hits are copied out. A newer source that holds the key
with a non-matching value or a tombstone drops the older hit: a get on the newer sources checks each hit. No other scan asks a Bloom filter.

A key and a value stay in place in the block bytes, which are never written once read, until the scan yields their entry.
One that it drops or passes copies no value, and its key only if it waits through several compares.

Every read judges the versions it finds in runs against one read point: the marks of the installed generation joined with
those of the memtable, taken in the same turn as the layers it reads. A version from a run is skipped when a mark covers it
(see [Range deletes](#range-deletes)), and then an older source does not win in its place. A scan skips a run unread when
one mark holds all its keys within the scan's bounds, with `through` at or past the run's `marksThrough`.

A `view` pins `appliedThrough`, the installed generation, the memtable chunks and the read point. Writes that commit during
the callback are invisible to it. `snap.rangeJoin` scans a range and point-reads one key per entry under that pin.

## Range deletes

A range delete removes every row in `[start, end)`, where `start` may be empty and `end` absent,
in one op. A delete whose resolved `through` is 0 keeps no mark and removes nothing. It covers a
version of a key in the range when the version's seq is at or below its `through`. A writer may
ask for a `through`; the record at seq `s` takes effect as `min(asked, s − 1)`, so a range delete
never covers its own batch and a later write into the range is read as usual.

The range deletes in effect form the marks, an unordered list of `(start, end, through, at)`,
where `at` is the seq of the record that holds it. The highest `through` among the marks that
hold a key judges it, so joining is concatenation. A read checks every live mark, so its cost
grows with their number until compaction retires them.

A version is judged in the layer that holds it:

* The memtable removes covered rows when it applies the record, so its rows need no check.
* A flush drops the ops its records' range deletes cover, then joins those marks into the manifest's.
* A merge drops a winning version that a mark of its base manifest covers, tombstones included,
  at any level: every older version of the key has a smaller seq, so the mark covers it too.
* A run records `marksThrough`: it holds no version past it, nor one that a range delete from a
  record at or below it covers. A flushed run takes its last seq, a compaction its base's `through`.

A mark retires when every run that overlaps it has `marksThrough` at or past its `at`: no run
left can hold a version it covers. Each flush and each compaction install retires the manifest's
marks against its new runs, and compaction drops or rewrites the runs that hold a mark back (see
[Planning](#planning)), so its rows leave the disk.

## Large values

A value over 1 MiB is a row of `wal` under `[seq, at]`: the seq of its record and its place among the record's large puts. The record,
the memtable, the runs and the broadcast hold that reference and no byte of the value, and each read loads it from IndexedDB. The row commits with its record. The host
deletes it once no state a tab can read, and no manifest recovery could record, refers to it. The formats and the steps are in [large-values.md](large-values.md).

## Reserve

`reserve` holds 24 MiB. When the browser refuses a write, the host removes the file, the write runs again, and `db.onStorageFull`
asks a tab to free space. kv never removes a row itself. The steps are in [reserve.md](reserve.md).

## Multi-tab coordination

### Seeing other tabs' writes

After an append commits, a tab posts `{ kind: "rows", rows }` on the
BroadcastChannel `opfs-lsm-layers/<name>`: the WAL rows it appended, each `{ seq, record }`. A row is posted when it commits, unless the tab posted in
the last 4 ms. Then it waits for the first commit past that time, a timer, or `close`, and one
message carries every row that waited: a post costs per message, not per row. A row that commits after `close` is posted at once. A hidden page
posts every row when it commits, and what waits when it becomes hidden, because browsers slow
and stop its timers. Every other tab applies the records in the order given ([Memtable](#memtable)).

A tab therefore sees the write of another tab a moment after its ack, and a few milliseconds
later during a burst. `db.sync()` closes the gap: it reads the WAL tail and applies everything
acked before the call. The broadcast is an optimization. The WAL tail is the source of truth.

### Installing a generation

A tab installs a generation only when the WAL tail tells it to, during `sync` or an append. The installed generation never holds a seq
past `appliedThrough`. If the tail names a generation the tab has not loaded, the tab loads the manifest and opens its runs outside the
transaction, then reads the tail again. An open starts that load before it reads the records. A flush or a compaction records the
manifest's head in `meta.manifest`, and such a tail reads it: when the copy decodes to that generation, the tab opens its runs while it
reads the manifest file for their block indexes. The load fails without the file, which a power loss can lose while the copy stays.
Recovery never reads the copy. An open also reads ahead of IndexedDB, which answers last in a cold tab: meanwhile it lists `m/`, reads the
newest manifest and holds its runs. The first load takes the held runs, and the manifest, when they are its generation's. The open lets go of the rest.

The first load of an open takes each run's lock and does not check that its file is there, since a check costs the browser process as much
as an open of the file, and a large database has far more runs than a first screen reads. The read worker opens a held file at its first
read, or once no lock request waits, one at a time.

After a flush or a compaction step, the host posts `{ kind: "generation" }` on the channel, and tabs call `sync`.

### Loading a generation under churn

The host removes the runs of a replaced generation once no tab holds them open. The read worker holds a run open for a tab by
taking a shared Web Lock `opfs-lsm:<name>:run:<path>` before it checks that the file exists. On close it closes its handle, then
releases the lock. The host removes a run only under that lock, taken exclusively with `ifAvailable`. A slow tab could therefore
lose every load to a newer generation. The tab and the host share the Web Lock `opfs-lsm-reclaim/<name>` to prevent this:

* The first try of a tab takes no reclaim lock. After a try that must run again (a file was missing, or the
  tail named a generation the tab had not loaded), every later try holds it **shared**, from the tail read to the last run open.
* The host removes files only while it holds the reclaim lock **exclusively**, and it asks with `ifAvailable`. While a tab holds the lock, the host removes nothing, and [looks again](#installing) once the database is quiet.
* `openDb` holds the lock `opfs-lsm-open/<name>` **shared** from before its first read until it resolves. The host, once it has the reclaim lock,
  asks for the open lock the same way and lets it go at once. An open that starts after that look finds the generation the host removes by, or a
  newer one. So every run that the first load of an open finds recorded stays until the tab holds it.

Under the lock, no removal can run, so the manifest and every run of the recorded generation are
on disk and the load succeeds. The host never waits for the lock, so no tab can stall a flush or
a compaction. A tab can only delay the removal of garbage.

A try that finds a file missing under the lock has the host reconcile ([Recovery](#recovery)). After 8
such tries the tab throws `CorruptDatabaseError`.

A tab keeps its generation when a tail has a lower `ingestedThrough` than the installed one, or
names a lower generation and is not ahead of its memtable: it was read before that generation was
recorded. A lower generation ahead of the memtable follows a repair, and is installed.

## Ingest

Ingest moves WAL records into L0 runs. It runs in the host.

### Trigger

Per database, the host counts the pending bytes: the key and value bytes of the ops that are not yet
folded. A record counts as at least 32 bytes per op, and a large put counts 128 KiB besides its key. Each `rows` message adds what its records count. When the count reaches 1 MiB, the
host flushes. Once an eighth of the limit waits, the host also flushes
2 s after the last `rows` message, or 5 s after the first since a flush began or the last 5 s wait ended, so an open replays a short tail. At the 2 s point the host also counts the runs that a range delete covers whole (see [Planning](#planning)), for each range delete it heard or measured that the recorded generation does not yet hold, so a lone range delete flushes and compaction frees those runs. A covered run counts its bytes, and 128 KiB for each large value it refers to.

`openDb` registers the tab with the host. The host then measures the uningested records, so a
database left over the limit catches up on open. The count only decides when to flush. Every
flush reads the WAL, so a missed broadcast delays a flush and loses nothing. After a failed
flush, the host counts no covered run, and waits for another 1 MiB of writes or the next open.

### Flush

A flush notes the head when it starts, then folds the WAL from `ingestedThrough` into one L0
run per `flushRunBytes` of op bytes, oldest first (see [Memory budget](#memory-budget)). One
flush runs at a time per database. A record acked after the start can join a later run of the
same flush, because each run reads the WAL as it stands; the rest wait for the next flush.

For each run, under the exclusive section for the database, the host:

1. Reconciles (see [Recovery](#recovery)). The recorded generation is `G`, and the highest manifest number in use is `top`.
2. Reads the WAL records above `ingestedThrough`, oldest first, up to `flushRunBytes`. A run
   takes at least one record, and counts its records as the trigger does.
3. Folds them to the last op per key, in key order, keeping the seq of each op, and drops each
   op that a range delete of the same records covers.
4. Writes `l0/<first>-<last>.sst`, unless no op is left.
5. Writes manifest `top + 1` with `through = <last>`, listing the new run in front of the runs of manifest `G`,
   and the marks of `G` joined with those of the records (see [Range deletes](#range-deletes)).
6. In one IndexedDB transaction, sets `ingestedThrough = <last>`, raises `generation` to `top + 1` with the head of its manifest, and truncates the WAL (see [Truncation](#truncation)).
7. Deletes the manifests older than the recorded generation, unless a tab holds the reclaim lock.

The exclusive section is a promise chain in the host plus the Web Lock `opfs-lsm-ingest/<name>`,
which covers the [several hosts](reserve.md#several-hosts) that can serve one database.
A compaction install can take the section between two runs.

### L0 stop

At `l0StopRuns` L0 runs, a flush publishes nothing and waits for the next compaction step to
install. The stop is one less than the source limit of a merge, so one step can take almost all of L0. If the compaction
pass it waits for ([Installing](#installing)) ends without an install, the flush publishes its run anyway. A compaction that cannot help
delays a flush by that pass, and the one in progress, and never blocks it. While another host compacts, the flush waits for that host's pass to end.

## Compaction

Compaction keeps a leveled layout. Levels are created as they fill, with no maximum depth. Budgets count bytes on disk. L1 to L3 hold merged runs with too few bytes to rewrite L4 for.

| Level | Runs | Budget |
|---|---|---|
| L0 | Overlap, newest first | 4 runs |
| L1 to L4 | Disjoint, sorted by key | 40 MiB each |
| Ln, n > 4 | Disjoint, sorted by key | 40 MiB × 10^(n−4) |

### Planning

The planner reads only the manifest. It first drops the runs that one mark covers whole, which a
scan with no bounds would skip (see [Reads](#reads)). That step reads and writes no run. Otherwise
the planner scores each level and serves the highest score, so L0 can pass 4 runs while a deeper level is further over budget. On a tie the shallower level wins. L1 to L3 have no score while L0 holds over half of `maxSources`.

* L0 scores its run count over 4, and reports at 4 runs, or at 2 in the pass of a [quiet](#installing) database. Its step takes the oldest L0 runs, at most `maxSources − 4`, and the
  runs they overlap in L1. It goes on down, to L4 at most, while the runs it overlaps in the next level hold no more bytes than
  it has taken, or fit L4's budget with them, and writes to the last level it reached.
* A deeper level scores its bytes over its budget, and reports past 1. Its step picks the run whose overlapping bytes in the
  next level are the smallest fraction of its own size, and merges it with those runs into the next level, or from L1 to L3 with all it overlaps down to L4.
* When no level reports, the first run in L1 to L3 moves down to L4 the same way, so only a database that new runs keep busy has these levels.
* Last, a mark step takes the first run that keeps a range delete from retiring: the
  L0 step for an L0 run, otherwise that run alone, rewritten into its own level.

A plan is `bottom` when no run below the output level overlaps the inputs. Only a bottom merge drops tombstones.

### Merging

A merge step reads its inputs as sources, newest first. Each L0 run is one source. The disjoint
overlapped runs of each deeper level are one source together. A step has at most `maxSources` sources.

The merge is a session that the host pumps. The host opens it with each input run's size and block index, as the manifest
records them, and the session owns every offset. Each pump stops between two keys and asks the host for one thing:

| Stop | The host |
|---|---|
| NEED | reads the listed byte ranges of the inputs and feeds them in |
| WRITE | writes the bytes to the open output run |
| RUN_END | finishes that file and records its size, key range and block index |
| YIELD | gives the event loop a turn |
| DONE | installs the outputs |

For a key, the newest source wins, and is dropped when a mark covers it. The session checks each
input's index before any read and refuses one that does not end where the run's footer says, and
checks a run's CRC before it uses its last entries. Outputs are runs of ~4 MiB, `c<top + 1>.<i>`.

A step holds about one read window of blocks per source, the input runs' indexes as the host passed
them, and four bytes per input block, plus the open output block and its bloom and index. A step that a flush waits for, and an L0 step of over half `maxSources`, keeps one write in flight
and reads its last source, the deepest level it takes, a window ahead. A corrupt input or a failed read or write installs nothing and deletes every output.

### Memory budget

The budget, 32 MiB, is the memory the host may spend on flushing and compacting one database,
its wasm heap and run data in flight. It is at least 8 MiB.
The other figures follow from it, rounded down to a multiple of 128 bytes, so more never lowers one:

| Budget | `flushRunBytes` | `maxSources` | `l0StopRuns` | Read window | Recycle at |
|---|---:|---:|---:|---:|---:|
| 16 MiB | 0.875 MiB | 44 | 43 | 64 KiB | 8 MiB |
| 32 MiB | 1.75 MiB | 49 | 48 | 128 KiB | 16 MiB |
| 64 MiB | 3.5 MiB | 49 | 48 | 256 KiB | 32 MiB |

Past 64 MiB only the recycle threshold grows. The budget counts live memory. Garbage that the
browser has not collected yet comes on top of it.

Merges take turns across the databases of one host, because the wasm module holds one
merge session. A flush does not wait for a merge. It runs between the pumps of the session.

Wasm memory never shrinks. After a flush run or a compaction step, if no merge session is open
and the instance holds more than the recycle threshold, the host replaces the instance.

### Installing

The merge holds the Web Lock `opfs-lsm-compact/<name>` and its turn among merges, and not the
exclusive section, so flushes go on while it runs. A flush adds L0 runs in front of the inputs, which leaves the plan valid. To install,
under the exclusive section, the host:

1. Reconciles, and checks that every input is still in the recorded manifest `G`.
2. Writes manifest `top + 1`, with the inputs replaced by the outputs, and the `through` and
   marks of `G`, retired against the new runs.
3. Raises `meta.generation` to `top + 1`.
4. Sweeps (see [Crash behavior](#crash-behavior)): deletes the older manifests, and every run outside `top + 1` that no tab [holds open](#loading-a-generation-under-churn).

A pass runs up to 8 steps, sweeps if it installs none, and starts another if it used all 8. A request settles with the first pass that
starts after it, which the requests during a pass share, or, if that pass used all 8, with the first pass after it that did not.

A sweep leaves a run that a tab holds open, and deletes nothing while a tab holds the reclaim lock or opens the database, so a host can stop before the runs that it replaced are gone. Each host therefore keeps, in memory, the `generation` and `destroyedTop` that `meta` held at its last sweep that left no run. While `meta` holds other values, the host owes a sweep, whichever host wrote them. A host also owes a sweep once its first tab opens the database.
The host looks 2 s after the last of these events: a tab of the host opens the database, a `rows` or `generation` message arrives, a read worker posts on the BroadcastChannel `opfs-lsm-released/<name>`, a flush that the [trigger](#trigger) started ends, or a tab's reclaim or open lock stops a sweep. A read worker posts once it has released a run lock. If the trigger starts a flush when the host looks, the pass after that flush sweeps. Otherwise the host runs a pass if it owes a sweep or its last pass left 2 L0 runs. So a quiet database gives back the inputs of its last compaction once no tab reads them, even after the host that compacted has stopped. A tab that dies posts nothing, and its runs go with the next sweep.

## Destroy

`destroyDb(name)` removes a database, without opening it, so it also removes one that `openDb`
refuses as corrupt. Seen from the log, it is one entry that deletes every key: the writes acked
before it are gone, and the next open starts an empty database past it. An app that keeps the
database empties it with `deleteRange({})`, an ordinary write.

### Removing

`destroyDb` runs in the calling page and starts no host. It:

1. Takes the Web Lock `opfs-lsm-open/<name>` exclusively, then the compaction and ingest locks.
   `openDb` holds the open lock shared until it resolves, so no open is half done, and an open
   that starts meanwhile waits, then opens an empty database.
2. Opens `opfs-lsm-wal/<name>` one version up, which closes every other connection first (assumption 7). Each handle closes, with
   a `closed` event whose `reason` is `"destroyed"`, and no write by an earlier connection commits after this step. Before its
   connection closes, a handle has the read worker close its sync access handles, which would stop step 5. No other open names a
   version. If neither store of the database exists, it stops here and creates nothing.
3. Commits in one IndexedDB transaction at durability `"strict"`, which completes only once it is
   on disk. It drops every WAL record and records generation 0, with `ingestedThrough` one past
   every seq the WAL or a manifest on disk names, and `topGeneration` and `destroyedTop` at the top
   manifest number. This is the commit point: after it, recovery adopts no manifest on disk. Rule 1
   needs a `through` past `head`, rule 2 keeps the recorded generation, and rule 3 skips every
   manifest numbered up to `destroyedTop`.
4. Writes that `ingestedThrough` and `destroyedTop` under `<name>` in `opfs-lsm-destroyed`, as
   `head` and `top`, at durability `"strict"`, never below a row already there.
5. Removes `m/`, then the folder `opfs-lsm/<name>/`.
6. Deletes `opfs-lsm-wal/<name>`.

With `opfs-lsm-wal/<name>` gone already, it skips steps 3 and 6, and step 4 takes `head` one past
the highest `through` and `top` at the highest number of the manifests on disk. With no manifest,
it writes no row. The row is on disk before step 5 starts, so a power loss that keeps any remove
keeps the row, and the next open starts past it ([rule 0](#the-rule)).

Only `openDb` creates either store. The host opens each only if it exists, at the start of every
operation, and stops when either is gone.

## Change events

`db.changes(listener)` reports each WAL record that a handle applies to its memtable, with its ops, whichever path brought
it: its own commit, a broadcast or a catch-up read. The op of a large put, `putLarge`, has the key and no value.

* Every applied seq is announced once, in seq order, after reads can see it.
* An append can carry no ops: the row of an `update` that took another seq than its header names.
* `gap` replaces the records that a handle skipped because a flush folded them before it read
  them, or because a repair recorded another generation. A listener reads again.
* `closed` is the last event. Its `reason` is `"destroyed"` when `destroyDb`, the browser or
  DevTools deleted the handle's WAL database, or the browser closed its connection by force.

## Recovery

Writes go to two stores, and nothing orders one against the other on disk. No OPFS `close` and no
IndexedDB commit is an fsync, except a commit at durability `"strict"`. After a power loss, each
store keeps a prefix of its own completed writes, and the two prefixes are independent. Acked
writes may be lost. The database must still open, and read the fold of one prefix of the log.

### The invariant

A manifest is **intact** when every run it lists is on disk and, unless it is the recorded one, every
[large value](#large-values) its runs list is stored. The write order keeps two facts true at every prefix of each store:

1. **Every intact manifest is a log prefix.** Its runs hold the fold of exactly the seqs
   `1..through`. A run is written before any manifest lists it, and a path that a manifest lists never gets other rows.
2. **WAL records are log entries.** `head` never moves down, and recovery and `destroyDb` move it
   past every seq that any manifest on disk names. New manifests number past `topGeneration`.

So any intact manifest, followed by the WAL records `through + 1..head` with no gap, is a log
prefix. Without those records, the manifest alone is one.

### The rule

`reconcile` picks the manifest to record:

0. **Nothing recorded, and `opfs-lsm-destroyed` has a row for the name.** `destroyDb` removed a
   database of this name. Record generation 0 as `destroyDb` does, at durability `"strict"`, with
   `ingestedThrough` at least the row's `head` and `destroyedTop` at least its `top`, then delete
   the row. A manifest numbered past the row's `top` was written by a database born after the
   removal, whose WAL database was then lost: record generation 0 at the row's own `head` and
   `top` instead, delete the row, and go on to rules 1 to 3, which recover that database. While
   `opfs-lsm-wal/<name>` records a generation, the row is ignored.
1. **OPFS kept seqs that IndexedDB lost.** The newest intact manifest that is numbered past the
   recorded one and whose `through` is past `head`. It is a longer prefix than the WAL.
2. **Otherwise the recorded manifest**, if it is intact.
3. **Otherwise IndexedDB recorded a manifest that OPFS lost, or recorded none.** The newest intact manifest
   numbered past `destroyedTop`, or the empty generation 0. A manifest file that is missing or
   empty counts as lost.

In a running database only rule 2 applies. A manifest newer than the recorded one is a flush's, not recorded yet, or a leftover
of a crash between a publish and its IndexedDB commit. Its seqs are still in the WAL, so it is ignored.

### Recording a manifest

Recording is one IndexedDB transaction. It writes only if `meta` still reads what reconcile
read. It pairs the manifest with the WAL:

* With `head` unchanged, `ingestedThrough` becomes `through` when `through` is at or past it, and
  the seqs above `through` are uningested again when the WAL holds all of them.
* Otherwise every record is dropped, `head` moves up by at least one, and `ingestedThrough` moves
  to it. The database is the manifest alone, and every tab still open is behind it and follows.

The same transaction moves `head` past the highest `through` of any manifest on disk, and
`topGeneration` past every manifest number seen.

### Corruption is not a power loss

OPFS publishes a file whole, and the host removes a run only after the recorded manifest stops
listing it. A manifest numbered past the recorded one keeps its runs (see [Crash behavior](#crash-behavior)).
A power loss therefore never leaves a manifest that fails to decode, or the recorded manifest on
disk with a run missing. Those states are corruption. Recovery throws `CorruptDatabaseError` and
writes nothing, so the database stays as it is on disk. An `openDb` that throws closes everything
it opened, so `destroyDb` can run next.

* The recorded manifest does not decode: refuse.
* The recorded manifest lists a run that is gone: an intact manifest whose `through` is at or past
  `ingestedThrough` may stand in, for the next open. Otherwise refuse. An open does not look for the
  runs. A read that needs the run has the host reconcile, waits up to 5 s for it, then rejects with
  `CorruptDatabaseError`, or with what kept the host from finishing: the next failed read asks again.
* Rule 3 meets a manifest that does not decode before it meets an intact one: refuse.

### Who reconciles

* The host, under the exclusive section: at each flush and compaction install, when an open or a corrupt read asks,
  and before a sweep, except one in a pass that installed nothing: that sweep writes nothing, and
  runs only when a reconcile would keep the recorded generation.
* `openDb` checks while it reads the tail and loads its generation. It records generation 0 for a
  database with nothing stored, and asks the host for every other write, and for any manifest numbered
  past the recorded one: a flush may be recording it, and a crash may have left one that waits for a
  later flush to reclaim it. It applies that tail only when nothing was written, and reads again
  otherwise. A tab writes only after this check.

## Crash behavior

Each step writes new files before anything points at them, and deletes files only after nothing points at them.

A **process crash** keeps every completed write of both stores. Every acked write survives.

| Crash after | State on reopen |
|---|---|
| Append, before `complete` | The batch is not in the WAL. The caller got no ack. |
| L0 run written, before its manifest | The run is garbage. The records are in the WAL. |
| Manifest written, before the IndexedDB commit | The manifest is ignored. The records are in the WAL, and the next flush folds them again. |
| IndexedDB commit, before reclaim | Old manifests and runs stay until a later pass removes them. |
| Compaction outputs written, before install | The outputs are garbage. |
| The commit of a `destroyDb`, before its removes finish | The database is empty. A sweep, or the next `destroyDb`, removes what is left. |

A sweep removes the run files that no tab holds open and that neither the recorded manifest nor a newer one past `destroyedTop` lists.
Such a manifest is one whose IndexedDB commit failed or never ran, and it keeps its runs until a later flush removes it.

A **power loss** keeps a prefix of the commits of IndexedDB and a prefix of the file operations
of OPFS, independently.

| IndexedDB kept | OPFS kept | Reopen |
|---|---|---|
| The commit of a flush | Not its run or manifest | Rule 3. The previous manifest is intact, and the WAL still holds the seqs that flush folded. Nothing is lost. If OPFS lost more than one flush, the WAL is dropped. |
| Not the commit of a compaction | Its manifest and its removals | Rule 3. The new manifest is intact and has the same `through`. Nothing is lost. |
| Some appends, not the flush after them | The manifest of that flush | Rule 1. `head` moves to its `through`. |
| Nothing | Some manifests | Rule 1 records the newest intact one, and `head` moves past its seqs. One that lists a large value is not intact: the values were in IndexedDB. |
| The delete of a large value | Not the manifest that stopped listing it | Rule 3 skips each manifest that lists the value and records the newest intact one before it, or generation 0. The host deletes a value 60 s after its last reference went, so the files lost are older than that. |
| The commit of a `destroyDb` | Any prefix of its removes and of later ops | No manifest from before it is adopted. The database holds a prefix of the writes after it, or none. |
| Not the commit of a `destroyDb` | None of its removes | The commit was not on disk, so no remove had started. As if it had not run. |
| The deletion of a `destroyDb` | Any prefix of its removes | Rule 0. No manifest from before it is adopted. |

## Limits

| Limit | Value |
|---|---|
| Key | 8 KiB. A range bound may be one byte longer, so `key ++ FF` bounds every key that continues the longest key. |
| Batch | 8 MiB, counted as the key bytes, the bytes of values up to 1 MiB, a range delete's bounds, and 256 bytes for each op. A value over 1 MiB is a [large value](#large-values): it holds 64 MiB at most, and so do those of one batch together. |
| Database name | `[A-Za-z0-9_-]{1,64}` |

## Where code runs

| Work | Thread | Language |
|---|---|---|
| Append, memtable, point get, range merge, bloom checks | Tab main thread | TypeScript |
| Open and read run files for every tab of a page | Read worker | TypeScript |
| Filter a scan inside a block | Tab main thread | TypeScript |
| Fold the WAL into L0, encode SSTs | Host | TypeScript applies range deletes, wasm sorts and encodes |
| Compaction merge, CRC check | Host | wasm session, pumped by TypeScript |

A `get` whose blocks are cached posts no message. The read worker is one dedicated Worker per page, started when the page's first
open begins, before it asks for the open lock, and ended once its last handle closed. It reads through a sync access handle opened
with `mode: "read-only"` where the browser takes that option (Chromium), so several tabs can hold one run, and through `getFile()`
elsewhere, one slice per span of the nearby blocks one message asks for. The host writes each file through `createWritable()`. Where OPFS has none, the host runs in a dedicated Worker and
writes `<name>.crswap` through a sync access handle, flushes it and renames it into place, if a scratch file in `opfs-lsm/`
written that way at worker start reads back. A host that can do neither writes no file: it answers a flush with the recorded
generation, so every record stays in the WAL ([costs](browser-support.md#where-the-host-cannot-write)). The browser refuses OPFS
when `getDirectory()` rejects with `SecurityError` or `UnknownError` on 3 tries in a row, as in a private window. The context then
writes no file, `opfs-lsm/<name>/` reads as empty and refuses every file call, and `destroyDb` removes only the WAL database. Only
a database whose recorded generation is 0 or none opens, on its WAL alone; any other rejects with `StorageUnavailableError` with
nothing written. A tab ends its dedicated Worker host at a `pagehide` into the back/forward cache and starts another at
`pageshow`, which gets the tab's watches and unanswered calls. Once a host worker fires `error`, as when its script does not
load, the handle's unanswered and later calls to it reject with `StorageUnavailableError`.

## Assumptions about the platform

1. IndexedDB serializes `readwrite` transactions that share a store, across tabs and workers, in creation order. An aborted
   transaction reverts the key generator of the store. An `add` at an explicit number moves the generator past it, and deleting
   the record does not move it back. A key that is an array moves no generator, and sorts after every number.
2. OPFS publishes a file whole: at `createWritable().close()`, or at the rename of a staged file flushed before it.
3. Each store keeps the order of its own completed writes across a power loss, so a prefix of them survives. Nothing orders
   IndexedDB against OPFS, or two IndexedDB databases, except that an IndexedDB transaction at durability `"strict"` completes
   only once it is on disk. A recursive OPFS removal is a series of removes in no promised order.
4. A SharedWorker with the same URL and name is shared by every tab of the origin.
5. Web Locks are shared by the tabs and workers of an origin, and the browser releases the locks of a context when it goes
   away. It takes the requests and releases of one context in order, and a query lists the locks held and the ones asked for.
6. BroadcastChannel delivers the messages of one sender in order. Messages may arrive late or not at all.
7. An IndexedDB open at a higher version sends `versionchange` to every other connection and waits until each has closed.
